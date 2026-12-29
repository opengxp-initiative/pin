import { randomBytes } from 'node:crypto';
import type { Auth } from './auth.ts';
import { digest, requireValue, type RecordData, type Scope, type Store } from './store.ts';
import type { Claims } from './oidc-client.ts';
import { mappableRoles, type Provider } from './oidc-providers.ts';
import { claimOnce } from './oidc-once.ts';
import { dutyRoles } from './duties.ts';
import { isLinkedMembership } from './memberships.ts';
import { heldOutsideScim } from './scim-model.ts';
import { emailKey, normalizeEmail } from './email-address.ts';

const str = (v: unknown) => (typeof v === 'string' ? v : '');

/** The verified email the provider vouches for, or '' when it vouches for none. */
export function verifiedEmail(provider: Provider, claims: Claims) {
  const email = normalizeEmail(
    str(claims.email) || (provider.preset === 'entra' ? str(claims.preferred_username) : ''),
  );
  if (!email.includes('@')) return '';
  // Entra tenants own their users' addresses; `xms_edov: false` marks a domain the tenant has not verified.
  if (provider.preset === 'entra') return claims.xms_edov === false ? '' : email;
  return claims.email_verified === true ? email : '';
}

/** Provider-level checks that depend on the claims, before any account is touched. */
export function requireProviderClaims(provider: Provider, claims: Claims, issuer: string) {
  requireValue(claims.iss === issuer, 'Issuer mismatch', 401);
  if (provider.preset === 'google' && provider.hd)
    requireValue(str(claims.hd).toLowerCase() === provider.hd, 'Account is outside the permitted Google domain', 403);
  if (provider.preset === 'entra') {
    const tid = str(claims.tid).toLowerCase();
    const allowed = provider.allowedTenants.length ? provider.allowedTenants : [provider.tenant];
    const byGuid = allowed.some(t => t === tid);
    // A single tenant given as a domain name cannot be compared with `tid`; its issuer already pins the tenant.
    requireValue(
      byGuid || (provider.allowedTenants.length === 0 && !/^[0-9a-f-]{36}$/.test(provider.tenant)),
      'Tenant is not permitted',
      403,
    );
  }
}

const roleRank = (roles: string[]) =>
  roles.includes('admin') ? 'admin' : roles.includes('reviewer') ? 'reviewer' : 'employee';

/** Role values the claim carries that the admin pre-mapped. Anything else in the claim is ignored. */
export function mappedRoles(provider: Provider, claims: Claims): string[] | undefined {
  if (!Object.keys(provider.groupRoles).length) return undefined;
  // Entra replaces a long group list with a pointer; we cannot tell, so we neither grant nor revoke.
  if (provider.preset === 'entra' && (claims._claim_names as RecordData | undefined)?.groups) return undefined;
  const raw = claims[provider.groupClaim];
  const values = (Array.isArray(raw) ? raw : raw ? [raw] : []).filter((v): v is string => typeof v === 'string');
  const granted = values.map(v => provider.groupRoles[v]).filter(r => mappableRoles.includes(r));
  return [...new Set(granted)];
}

export type Resolution = { user: RecordData; scope: Scope };

/**
 * Finds or creates the Pin user for an ID token. Order: the stable (issuer, sub) link; a pending invite; a SCIM
 * `externalId` from this provider's provisioning client; the provider-verified email, once; just-in-time provisioning when the provider allows it. After the first link
 * only (issuer, sub) identifies the person, never the email.
 */
export async function resolveAccount(
  store: Store,
  auth: Auth,
  scope: Scope,
  provider: Provider,
  claims: Claims,
  inviteDigest?: string,
): Promise<RecordData> {
  // A membership from another workspace never takes a sign-in identity: the person signs in at home and switches.
  const users = (await store.list('user', scope)).filter(u => u.kind !== 'api' && !isLinkedMembership(u));
  const linked = users.find(u => hasIdentity(u, provider.id, claims));
  let user = linked;
  if (!user) user = await linkByInvite(store, scope, users, inviteDigest);
  if (!user) user = linkByExternalId(users, provider, claims);
  const email = verifiedEmail(provider, claims);
  if (!user && email) user = await linkByEmail(users, provider.id, email);
  if (!user && provider.provisioning === 'jit')
    user = await provision(store, auth, scope, provider, claims, email, users);
  requireValue(user, 'No Pin account is linked to this identity; ask an administrator for an invitation', 403);
  requireValue(user.active, 'This account is deactivated', 403);
  if (!linked) user = await link(store, scope, user, provider, claims, email);
  return syncRoles(store, auth, scope, provider, claims, user);
}

const hasIdentity = (user: RecordData, providerId: string, claims: Claims) =>
  (user.identities ?? []).some(
    (i: RecordData) => i.providerId === providerId && i.issuer === claims.iss && i.sub === claims.sub,
  );

async function linkByInvite(store: Store, scope: Scope, users: RecordData[], inviteDigest?: string) {
  if (!inviteDigest) return undefined;
  const claimed = await claimOnce(store, 'identity-invite', inviteDigest, scope);
  requireValue(claimed && claimed.data.expiresAt > Date.now(), 'Invitation is invalid, expired or already used', 403);
  const user = users.find(u => u.id === claimed.data.userId);
  requireValue(user, 'Invited account no longer exists', 403);
  return user;
}

/**
 * A user SCIM provisioned for this provider carries the IdP's own id as `externalId`: Entra's object id (`oid`
 * claim; map objectId to externalId) or, elsewhere, the subject. Only that provider's SCIM client can set it.
 */
function linkByExternalId(users: RecordData[], provider: Provider, claims: Claims) {
  const ids = [str(claims.oid), claims.sub].filter(Boolean);
  const matches = users.filter(
    u =>
      u.scimManaged &&
      !u.scimDeleted &&
      !heldOutsideScim(u) &&
      u.scimProviderId === provider.id &&
      u.externalId &&
      ids.includes(u.externalId) &&
      !(u.identities ?? []).some((i: RecordData) => i.providerId === provider.id),
  );
  requireValue(matches.length <= 1, 'More than one Pin account has this external id; ask an administrator', 409);
  return matches[0];
}

/** Email links an account only once per provider; a second subject with the same address is a different person. */
async function linkByEmail(users: RecordData[], providerId: string, email: string) {
  const matches = users.filter(
    u =>
      u.active &&
      emailKey(u.email) === email &&
      !(u.identities ?? []).some((i: RecordData) => i.providerId === providerId),
  );
  requireValue(matches.length <= 1, 'More than one Pin account has this email; ask an administrator', 409);
  return matches[0];
}

async function link(store: Store, scope: Scope, user: RecordData, provider: Provider, claims: Claims, email: string) {
  const identity = {
    providerId: provider.id,
    issuer: claims.iss,
    sub: claims.sub,
    email,
    linkedAt: new Date().toISOString(),
  };
  const updated = { ...user, identities: [...(user.identities ?? []), identity] };
  await store.put('user', updated, scope);
  await store.event(updated, 'identity.linked', { providerId: provider.id, issuer: claims.iss, sub: claims.sub });
  return updated;
}

async function provision(
  store: Store,
  auth: Auth,
  scope: Scope,
  provider: Provider,
  claims: Claims,
  email: string,
  users: RecordData[],
) {
  const domain = email.split('@')[1];
  requireValue(
    email && provider.allowedDomains.includes(domain),
    'Your email domain is not permitted for this workspace',
    403,
  );
  // An address belongs to one account; a second subject with it is not given a duplicate.
  requireValue(!users.some(u => emailKey(u.email) === email), 'Another account already uses this email', 409);
  const user = {
    id: 'sso-' + randomBytes(8).toString('hex'),
    name: str(claims.name) || email,
    email,
    role: 'employee',
    workspace: scope.workspace,
    active: true,
    scopes: auth.scopesFor('employee'),
    identities: [],
    provisionedBy: provider.id,
  };
  await store.put('user', user, scope);
  await store.event(user, 'identity.provisioned', {
    providerId: provider.id,
    issuer: claims.iss,
    sub: claims.sub,
    email,
  });
  return user;
}

/** Group mapping is authoritative for the roles it lists: the IdP can grant them and take them away. */
async function syncRoles(store: Store, auth: Auth, scope: Scope, provider: Provider, claims: Claims, user: RecordData) {
  const mapped = mappedRoles(provider, claims);
  if (!mapped) return user;
  const settings = await store.get('identity-settings', 'identity', scope);
  // The local break-glass administrator keeps their role whatever the IdP says.
  if (settings?.breakGlassAdminId === user.id) return user;
  const managed = Object.values(provider.groupRoles);
  const managesBase = managed.includes('admin') || managed.includes('reviewer');
  const role = managesBase ? roleRank(mapped) : user.role;
  const managesDuty = managed.some(r => (dutyRoles as readonly string[]).includes(r));
  const duty = managesDuty
    ? mapped.filter(r => (dutyRoles as readonly string[]).includes(r)).sort()
    : (user.roles ?? []);
  // Separation of duties: an administrator never also holds the privacy or legal role.
  const roles = role === 'admin' ? [] : duty;
  if (role === user.role && JSON.stringify(roles) === JSON.stringify(user.roles ?? [])) return user;
  const updated = { ...user, role, roles, scopes: auth.scopesFor(role) };
  await store.put('user', updated, scope);
  await store.event(updated, 'identity.roles-synced', {
    providerId: provider.id,
    previous: { role: user.role, roles: user.roles ?? [] },
    role,
    roles,
  });
  return updated;
}

export const inviteId = (token: string) => digest(token);
