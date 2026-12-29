import type { Config } from './config.ts';
import { z } from 'zod';
import { requireValue } from './store.ts';
import { proofFields } from './fresh-auth.ts';

/** Roles an identity-provider group may carry. Only the ones an admin lists in `groupRoles` are ever granted. */
export const mappableRoles = ['admin', 'reviewer', 'privacy', 'legal', 'qa'] as const;
export type MappableRole = (typeof mappableRoles)[number];

export type Provider = {
  id: string;
  name: string;
  preset: 'entra' | 'google' | 'oidc';
  /** Entra: the single tenant, or `organizations`/`common` with `allowedTenants`. Empty for other presets. */
  tenant: string;
  allowedTenants: string[];
  /** The OIDC issuer. For multi-tenant Entra the issuer is derived per allowed tenant when signing in. */
  issuer: string;
  clientId: string;
  /** Name of the server secret file (PIN_CREDENTIAL_FILE_<NAME>). The secret itself is never stored. */
  credentialRef: string;
  authMethod: 'client_secret' | 'private_key_jwt';
  /** Google Workspace domain; the ID token's `hd` claim must match. */
  hd: string;
  provisioning: 'invite' | 'jit';
  allowedDomains: string[];
  groupClaim: string;
  groupRoles: Record<string, MappableRole>;
  enabled: boolean;
  deleted: boolean;
  version: number;
  updatedBy: string;
  updatedAt: string;
};

const multiTenant = ['common', 'organizations', 'consumers'];
const guid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const domain = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/;

/** Operator overrides of the issuers (air-gapped mirrors, the in-process test issuer): config.ts `oidc`. */
export type OidcSettings = Config['oidc'];

export const providerBody = z
  .object({
    version: z.number().int().positive().optional(),
    id: z.string().regex(/^[a-z][a-z0-9-]{1,39}$/),
    name: z.string().trim().min(1).max(60),
    preset: z.enum(['entra', 'google', 'oidc']),
    tenant: z.string().trim().max(120).optional(),
    allowedTenants: z.array(z.string().regex(guid)).max(50).optional(),
    issuer: z.string().url().max(300).optional(),
    clientId: z.string().min(1).max(300),
    credentialRef: z.string().regex(/^[a-z][a-z0-9-]{1,39}$/),
    authMethod: z.enum(['client_secret', 'private_key_jwt']).default('client_secret'),
    hd: z.string().toLowerCase().regex(domain).optional(),
    provisioning: z.enum(['invite', 'jit']).default('invite'),
    allowedDomains: z.array(z.string().toLowerCase().regex(domain)).max(50).default([]),
    groupClaim: z.string().min(1).max(60).optional(),
    groupRoles: z.record(z.string().min(1).max(200), z.enum(mappableRoles)).default({}),
    enabled: z.boolean().default(true),
    reason: z.string().min(3).max(2000),
    ...proofFields,
  })
  .strict();
export type ProviderBody = z.infer<typeof providerBody>;

/** Turns the admin's input into a stored provider, applying the preset rules. Throws 400 on anything unsafe. */
export function buildProvider(body: ProviderBody, actorId: string, version: number, oidc: OidcSettings): Provider {
  const base = {
    id: body.id,
    name: body.name,
    preset: body.preset,
    clientId: body.clientId,
    credentialRef: body.credentialRef,
    authMethod: body.authMethod,
    provisioning: body.provisioning,
    groupRoles: body.groupRoles,
    enabled: body.enabled,
    deleted: false,
    version,
    updatedBy: actorId,
    updatedAt: new Date().toISOString(),
  };
  const scoped = presetFields(body, oidc);
  const domains = body.allowedDomains.length ? body.allowedDomains : scoped.hd ? [scoped.hd] : [];
  requireValue(
    body.provisioning === 'invite' || domains.length > 0,
    'Just-in-time provisioning needs at least one allowed email domain',
  );
  return { ...base, ...scoped, allowedDomains: domains, groupClaim: body.groupClaim ?? scoped.groupClaim };
}

function presetFields(body: ProviderBody, oidc: OidcSettings) {
  if (body.preset === 'google')
    return { tenant: '', allowedTenants: [], issuer: oidc.googleIssuer, hd: body.hd ?? '', groupClaim: 'roles' };
  if (body.preset === 'oidc') {
    requireValue(body.issuer, 'Generic OIDC needs an issuer URL');
    requireIssuerUrl(body.issuer, oidc);
    return { tenant: '', allowedTenants: [], issuer: body.issuer.replace(/\/$/, ''), hd: '', groupClaim: 'roles' };
  }
  const tenant = (body.tenant ?? '').toLowerCase();
  const allowed = (body.allowedTenants ?? []).map(t => t.toLowerCase());
  requireValue(tenant, 'Microsoft Entra needs a tenant ID or domain');
  requireValue(tenant !== 'consumers', 'Personal Microsoft accounts are not supported');
  if (multiTenant.includes(tenant)) {
    requireValue(allowed.length > 0, 'A multi-tenant Entra sign-in needs an explicit list of allowed tenant IDs');
    return { tenant, allowedTenants: allowed, issuer: '', hd: '', groupClaim: 'groups' };
  }
  requireValue(
    allowed.every(t => t === tenant) && (guid.test(tenant) || domain.test(tenant)),
    'Single-tenant Entra takes one tenant ID or domain and no other allowed tenants',
  );
  return { tenant, allowedTenants: [], issuer: `${oidc.entraAuthority}/${tenant}/v2.0`, hd: '', groupClaim: 'groups' };
}

function requireIssuerUrl(issuer: string, oidc: OidcSettings) {
  const url = new URL(issuer);
  requireValue(url.protocol === 'https:' || oidc.allowInsecure, 'The issuer must use https');
  requireValue(!url.search && !url.hash && !url.username, 'The issuer must be a plain URL');
}

/** The issuer to talk to for one sign-in. Multi-tenant Entra needs a concrete, allow-listed tenant. */
export function issuerFor(provider: Provider, tenantChoice: string | undefined, oidc: OidcSettings) {
  if (provider.preset !== 'entra' || !multiTenant.includes(provider.tenant)) {
    requireValue(provider.issuer, 'Provider has no issuer', 500);
    return provider.issuer;
  }
  const tenant = (tenantChoice ?? provider.allowedTenants[0] ?? '').toLowerCase();
  requireValue(provider.allowedTenants.includes(tenant), 'Tenant is not on the allow-list', 403);
  return `${oidc.entraAuthority}/${tenant}/v2.0`;
}

/** What a signed-out visitor may learn about a provider: enough to draw a button. */
export const publicProvider = (p: Provider) => ({ id: p.id, name: p.name, preset: p.preset });
