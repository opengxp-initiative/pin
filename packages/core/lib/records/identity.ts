import { z } from 'zod';
import { defineRecord, epochMs, iso, name, record, strings, text } from './spec.ts';

const identity = z.looseObject({
  providerId: z.string(),
  issuer: z.string(),
  sub: z.string(),
  email: z.string().optional(),
  linkedAt: iso,
});

const user = record({
  name,
  role: z.string().min(1),
  workspace: z.string(),
  active: z.boolean(),
  scopes: strings,
  // Password hash: `$scrypt$ln=…,r=…,p=…$salt$hash`, or a legacy hex hash with its `salt` (rehashed at sign-in).
  // Absent for API actors and identity-provider-only users.
  salt: z.string().optional(),
  password: z.string().optional(),
  email: z.string().optional(),
  identities: z.array(identity).optional(),
  // Extra duty roles (legal, privacy) on top of `role`.
  roles: strings.optional(),
  // Administration areas (people, security, ...) held without the full administrator role.
  adminAreas: strings.optional(),
  kind: z.literal('api').optional(),
  provisionedBy: z.string().optional(),
  // Membership in another workspace (id `<personId>@<workspace>`): the person's home record holds the sign-in identity.
  personId: z.string().optional(),
  homeWorkspace: z.string().optional(),
  addedBy: z.string().optional(),
  addedAt: iso.optional(),
  removedBy: z.string().optional(),
  removedAt: iso.optional(),
  // Deactivated by an administrator in Pin (SCIM keeps its own fields).
  deactivatedAt: iso.optional(),
  deactivatedBy: z.string().optional(),
  // How SCIM came to manage the account; adopted administrators and duty holders stay Pin's (SR-15).
  scimOrigin: z.enum(['created', 'adopted']).optional(),
});

const credential = record({
  actorId: z.string(),
  kind: z.enum(['session', 'device', 'api', 'schedule', 'delegated-api']),
  scopes: strings,
  expiresAt: epochMs,
  issuanceId: z.string().optional(),
  issuerKeyId: z.string().optional(),
  subjectKeyId: z.string().optional(),
  method: z.enum(['password', 'oidc']).optional(),
  provider: z.string().optional(),
  sub: z.string().optional(),
  authTime: iso.optional(),
  amr: strings.optional(),
  deviceId: z.string().optional(),
  delegationId: z.string().optional(),
  clientId: z.string().optional(),
  revoked: z.boolean().optional(),
  // A session moved by a workspace switch: where the person signed in, and the workspace it came from.
  signedInWorkspace: z.string().optional(),
  switchedFrom: z.string().optional(),
});

const delegation = record({
  workspace: z.string(),
  actorId: z.string(),
  scopes: strings,
  purpose: text,
  expiresAt: epochMs,
  revoked: z.boolean(),
  clientId: z.string().optional(),
  kind: z.literal('schedule').optional(),
  scheduleId: z.string().optional(),
  agentId: z.string().optional(),
  scheduleVersion: z.number().int().optional(),
});

const policy = record({
  version: z.number().int(),
  localOnly: z.boolean(),
  models: strings,
  presets: strings,
  tools: strings,
  destinations: strings,
  defaultModels: z.record(z.string(), z.string()).optional(),
  privateChat: z.looseObject({ enabled: z.boolean(), maxIdleMinutes: z.number().int().optional() }).optional(),
});

const idp = record({
  name,
  preset: z.enum(['oidc', 'entra', 'google']),
  clientId: z.string(),
  credentialRef: z.string(),
  authMethod: z.string(),
  provisioning: z.enum(['invite', 'jit']),
  groupRoles: z.record(z.string(), z.string()),
  enabled: z.boolean(),
  deleted: z.boolean(),
  version: z.number().int(),
  updatedBy: z.string(),
  updatedAt: iso,
  tenant: z.string().optional(),
  allowedTenants: strings.optional(),
  issuer: z.string().optional(),
  hd: z.string().optional(),
  groupClaim: z.string().optional(),
  allowedDomains: strings.optional(),
});

const oidcFlow = record({
  workspace: z.string(),
  providerId: z.string(),
  issuer: z.string(),
  purpose: z.enum(['login', 'step-up']),
  client: z.enum(['desktop', 'web']),
  popup: z.boolean(),
  challenge: z.string(),
  nonce: z.string(),
  verifier: z.string(),
  status: z.enum(['pending', 'used']),
  expiresAt: epochMs,
  actorId: z.string().optional(),
  stepUpPurpose: z.string().optional(),
  inviteDigest: z.string().optional(),
});

const oidcCode = record({
  challenge: z.string(),
  providerId: z.string(),
  sub: z.string(),
  authTime: iso,
  amr: strings,
  kind: z.enum(['login', 'step-up']),
  userId: z.string(),
  status: z.enum(['pending', 'used', 'revoked']),
  expiresAt: epochMs,
  purpose: z.string().optional(),
  nonce: z.string().optional(),
});

export const identityRecords = [
  defineRecord({
    kind: 'workspace',
    purpose: 'A workspace and the tenant it belongs to. The tenant of every other record comes from here.',
    schema: record({
      tenant: name,
      name,
      createdAt: iso.optional(),
      createdBy: z.string().optional(),
      /** Set on a dedicated IQ/OQ workspace (docs/qualification/iq-oq.md); never on a working workspace. */
      qualification: z.looseObject({ kind: z.literal('iq-oq'), parentWorkspace: z.string(), reason: text }).optional(),
      closedAt: iso.optional(),
      closedBy: z.string().optional(),
    }),
    owner: 'createdBy (platform operator)',
    retention: 'operational',
    personalData: 'none',
  }),
  defineRecord({
    kind: 'user',
    purpose:
      'A human account or an API actor: role, scopes, password hash, linked identity-provider subjects. A person ' +
      'who belongs to several workspaces has one such record per workspace, linked by `personId`.',
    schema: user,
    owner: 'the user (id); admins manage',
    scope: 'global-id',
    retention: 'operational',
    personalData: 'personal',
  }),
  defineRecord({
    kind: 'credential',
    purpose: 'A bearer credential (session, device, API key, delegation). The id is the SHA-256 digest of the token.',
    schema: credential,
    owner: 'actorId',
    scope: 'global-id',
    deletion: 'guard-allows',
    retention: 'operational',
    personalData: 'pseudonymous',
  }),
  defineRecord({
    kind: 'delegation',
    purpose: 'A time-bound delegation of scopes to a client or to a schedule.',
    schema: delegation,
    owner: 'actorId',
    retention: 'operational',
    personalData: 'pseudonymous',
  }),
  defineRecord({
    kind: 'policy',
    purpose: 'The workspace policy: allowed models, presets, tools and destinations. One record, id `policy`.',
    schema: policy,
    owner: 'workspace admin (policy:write)',
    retention: 'operational',
    personalData: 'none',
  }),
  defineRecord({
    kind: 'idp',
    purpose: 'An OIDC identity provider configured for the workspace. Holds a credential reference, never a secret.',
    schema: idp,
    owner: 'updatedBy (admin)',
    retention: 'operational',
    personalData: 'none',
  }),
  defineRecord({
    kind: 'identity-settings',
    purpose: 'Workspace sign-in rules: password allowed, break-glass admin, step-up MFA.',
    schema: record({
      version: z.number().int(),
      allowPassword: z.boolean(),
      breakGlassAdminId: z.string().nullable(),
      stepUpRequireMfa: z.boolean(),
    }),
    owner: 'workspace admin',
    retention: 'operational',
    personalData: 'none',
  }),
  defineRecord({
    kind: 'identity-invite',
    purpose: 'A single-use invitation to link an identity-provider account. The id is a digest of the invite token.',
    schema: record({
      userId: z.string(),
      status: z.enum(['pending', 'used']),
      expiresAt: epochMs,
      createdBy: z.string(),
    }),
    owner: 'createdBy',
    retention: 'operational',
    personalData: 'pseudonymous',
  }),
  defineRecord({
    kind: 'oidc-flow',
    purpose: 'One in-flight OIDC authorisation (state, nonce, PKCE verifier). Single use.',
    schema: oidcFlow,
    owner: 'actorId (step-up) or anonymous login',
    retention: 'operational',
    personalData: 'pseudonymous',
  }),
  defineRecord({
    kind: 'oidc-code',
    purpose: 'A single-use exchange code issued after a verified OIDC callback.',
    schema: oidcCode,
    owner: 'userId',
    retention: 'operational',
    personalData: 'pseudonymous',
  }),
  defineRecord({
    kind: 'fresh-ticket',
    purpose: 'A single-use proof that the human just re-authenticated, bound to one purpose.',
    schema: record({
      actorId: z.string(),
      purpose: z.string(),
      nonce: z.string(),
      providerId: z.string(),
      sub: z.string(),
      authTime: iso,
      amr: strings,
      status: z.enum(['pending', 'used', 'revoked']),
      expiresAt: epochMs,
    }),
    owner: 'actorId',
    retention: 'operational',
    personalData: 'pseudonymous',
  }),
  defineRecord({
    kind: 'session-handoff',
    purpose:
      'A single-use code, valid for a minute, that lets the Mac app open the Administration console in the ' +
      'browser as the same person. Stored by the digest of the code; redeeming it starts a new browser session.',
    schema: record({
      actorId: z.string(),
      credentialId: z.string(),
      status: z.enum(['pending', 'used']),
      expiresAt: epochMs,
    }),
    owner: 'actorId',
    retention: 'operational',
    personalData: 'pseudonymous',
  }),
  defineRecord({
    kind: 'device',
    purpose: 'A paired desktop device.',
    schema: record({
      actorId: z.string(),
      workspace: z.string(),
      name,
      createdAt: iso,
      // Unpaired by its owner or revoked by an administrator; its credential and grants are revoked with it.
      revoked: z.boolean().optional(),
      revokedAt: iso.optional(),
    }),
    owner: 'actorId',
    retention: 'operational',
    personalData: 'pseudonymous',
  }),
  defineRecord({
    kind: 'grant',
    purpose: 'A device-scoped folder grant: the folder fingerprint a device may read, with expiry.',
    schema: record({
      actorId: z.string(),
      workspace: z.string(),
      deviceId: z.string(),
      label: z.string(),
      folderFingerprint: z.string().optional(),
      createdAt: epochMs,
      expiresAt: epochMs,
      revoked: z.boolean(),
    }),
    owner: 'actorId',
    retention: 'operational',
    personalData: 'pseudonymous',
  }),
  defineRecord({
    kind: 'team',
    purpose: 'A named team used for team-level budgets.',
    schema: record({ name, createdAt: iso, createdBy: z.string() }),
    owner: 'createdBy (admin)',
    retention: 'operational',
    personalData: 'none',
  }),
  defineRecord({
    kind: 'team-membership',
    purpose: 'The teams of one user (id = user id) and the primary team that carries the spend.',
    schema: record({ userId: z.string(), teamIds: strings, primaryTeamId: z.string().nullable() }),
    owner: 'admin',
    retention: 'operational',
    personalData: 'pseudonymous',
  }),
  defineRecord({
    kind: 'scim-token',
    purpose:
      'A per-workspace SCIM provisioning bearer token. The id is the SHA-256 digest of the token, shown once; it opens /scim/v2 only.',
    schema: record({
      tokenId: z.string(),
      name,
      providerId: z.string().nullable().optional(),
      createdBy: z.string(),
      createdAt: iso,
      revoked: z.boolean(),
      revokedAt: iso.optional(),
      revokedBy: z.string().optional(),
    }),
    owner: 'workspace admin',
    scope: 'global-id',
    retention: 'operational',
    personalData: 'none',
  }),
  defineRecord({
    kind: 'logout-jti',
    purpose:
      'One use per back-channel logout token: the id is the digest of issuer and jti, so a replayed token is refused. Written by SQL.',
    schema: record({ at: iso }),
    owner: 'system',
    retention: 'operational',
    personalData: 'none',
  }),
] as const;
