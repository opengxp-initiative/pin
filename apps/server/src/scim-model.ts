import { requireValue, type RecordData } from './store.ts';
import { normalizeEmail } from './email-address.ts';

/**
 * The SCIM 2.0 User subset Pin keeps (RFC 7643 §4.1): userName, externalId, name, displayName, one work email
 * and active. Other attributes the IdP sends (title, department, the enterprise extension) are accepted and
 * dropped, so default Entra and Okta mappings do not fail provisioning.
 */
export const schemas = {
  user: 'urn:ietf:params:scim:schemas:core:2.0:User',
  list: 'urn:ietf:params:scim:api:messages:2.0:ListResponse',
  patch: 'urn:ietf:params:scim:api:messages:2.0:PatchOp',
  error: 'urn:ietf:params:scim:api:messages:2.0:Error',
};

/** The fields a SCIM client controls. Everything else on a Pin user (role, scopes, identities) stays Pin's. */
export type ScimFields = {
  userName: string;
  externalId: string | null;
  givenName: string | null;
  familyName: string | null;
  displayName: string | null;
  email: string | null;
  active: boolean;
};

/**
 * Accounts SCIM must never adopt, change, link or deactivate (SR-15): an account created outside SCIM (locally, by
 * invitation or by SSO) that holds the administrator role or a duty role. A leaked SCIM token could otherwise take it
 * over through the IdP or switch it off. An administrator changes such accounts in Pin. SCIM-created users carry
 * `scimOrigin: 'created'`; older ones are recognised by the `scim-` id that only SCIM creation assigns.
 */
export function heldOutsideScim(user: RecordData) {
  const created = user.scimOrigin ? user.scimOrigin === 'created' : String(user.id).startsWith('scim-');
  return !created && (user.role === 'admin' || (user.roles ?? []).length > 0);
}

export class ScimError extends Error {
  constructor(
    readonly statusCode: number,
    message: string,
    readonly scimType?: string,
  ) {
    super(message);
  }
}

export function fieldsOf(user: RecordData): ScimFields {
  return {
    userName: user.userName,
    externalId: user.externalId ?? null,
    givenName: user.givenName ?? null,
    familyName: user.familyName ?? null,
    displayName: user.name ?? null,
    email: user.email ?? null,
    active: Boolean(user.active),
  };
}

/** Reads a POST or PUT body. `active` defaults to the current value (true for a new user). */
export function fieldsFromResource(body: RecordData, current?: ScimFields): ScimFields {
  const userName = text(body.userName);
  if (!userName) throw new ScimError(400, 'userName is required', 'invalidValue');
  const emails = Array.isArray(body.emails) ? body.emails : [];
  const primary = emails.find((e: RecordData) => e?.primary === true || e?.primary === 'True') ?? emails[0];
  return {
    userName,
    externalId: text(body.externalId),
    givenName: text(body.name?.givenName),
    familyName: text(body.name?.familyName),
    displayName: text(body.displayName) ?? text(body.name?.formatted),
    email: emailOf(text(primary?.value)),
    active: body.active === undefined ? (current?.active ?? true) : bool(body.active),
  };
}

/** Applies a PatchOp (RFC 7644 §3.5.2) to the kept fields. Accepts Entra's capitalised ops and "True"/"False". */
export function applyPatch(current: ScimFields, body: RecordData): ScimFields {
  if (!Array.isArray(body.schemas) || !body.schemas.includes(schemas.patch) || !Array.isArray(body.Operations))
    throw new ScimError(400, 'Expected a SCIM PatchOp with Operations', 'invalidSyntax');
  const next = { ...current };
  for (const operation of body.Operations as RecordData[]) {
    const op = String(operation?.op ?? '').toLowerCase();
    if (!['add', 'replace', 'remove'].includes(op)) throw new ScimError(400, 'Unsupported patch op', 'invalidSyntax');
    const value = op === 'remove' ? null : operation.value;
    if (operation.path) setPath(next, String(operation.path), value);
    else if (value && typeof value === 'object') for (const [key, v] of Object.entries(value)) setPath(next, key, v);
    else throw new ScimError(400, 'A patch without a path needs an object value', 'invalidSyntax');
  }
  if (!next.userName) throw new ScimError(400, 'userName cannot be removed', 'mutability');
  return next;
}

function setPath(f: ScimFields, rawPath: string, value: unknown) {
  const path = rawPath.replace(/^urn:ietf:params:scim:schemas:core:2\.0:User:/i, '').toLowerCase();
  if (path === 'active') f.active = bool(value);
  else if (path === 'username') f.userName = text(value) ?? '';
  else if (path === 'externalid') f.externalId = text(value);
  else if (path === 'displayname') f.displayName = text(value);
  else if (path === 'name.givenname') f.givenName = text(value);
  else if (path === 'name.familyname') f.familyName = text(value);
  else if (path === 'name.formatted') f.displayName = text(value) ?? f.displayName;
  else if (path === 'name' && value && typeof value === 'object') {
    const name = value as RecordData;
    if ('givenName' in name) f.givenName = text(name.givenName);
    if ('familyName' in name) f.familyName = text(name.familyName);
  } else if (path === 'emails' || /^emails\[type eq "work"\]\.value$/.test(path) || path === 'emails.value')
    f.email = emailOf(Array.isArray(value) ? text((value[0] as RecordData)?.value) : text(value));
  // Any other attribute is not kept by Pin; accepting it keeps default IdP mappings working.
}

/** Supports `userName eq "…"` and `externalId eq "…"`, the filters Entra ID and Okta send to match users. */
export function parseFilter(filter: unknown): { attribute: 'userName' | 'externalId'; value: string } | undefined {
  if (filter === undefined || filter === '') return undefined;
  const match = /^\s*(userName|externalId)\s+eq\s+"((?:[^"\\]|\\.)*)"\s*$/i.exec(String(filter));
  if (!match) throw new ScimError(400, 'Only userName eq and externalId eq filters are supported', 'invalidFilter');
  const attribute = match[1].toLowerCase() === 'username' ? 'userName' : 'externalId';
  return { attribute, value: match[2].replace(/\\(.)/g, '$1') };
}

/** The SCIM representation of a provisioned Pin user. */
export function userResource(user: RecordData, base: string) {
  const f = fieldsOf(user);
  return {
    schemas: [schemas.user],
    id: user.id,
    ...(f.externalId && { externalId: f.externalId }),
    userName: f.userName,
    name: {
      givenName: f.givenName ?? undefined,
      familyName: f.familyName ?? undefined,
      formatted: f.displayName ?? undefined,
    },
    displayName: f.displayName ?? undefined,
    emails: f.email ? [{ value: f.email, type: 'work', primary: true }] : [],
    active: f.active,
    meta: {
      resourceType: 'User',
      created: user.scimCreatedAt,
      lastModified: user.scimUpdatedAt,
      location: `${base}/scim/v2/Users/${user.id}`,
    },
  };
}

export const listResponse = (resources: unknown[], total: number, startIndex: number) => ({
  schemas: [schemas.list],
  totalResults: total,
  startIndex,
  itemsPerPage: resources.length,
  Resources: resources,
});

export const errorBody = (status: number, detail: string, scimType?: string) => ({
  schemas: [schemas.error],
  status: String(status),
  detail,
  ...(scimType && { scimType }),
});

function text(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  requireValue(trimmed.length <= 300, 'SCIM attribute too long');
  return trimmed || null;
}

function bool(value: unknown) {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string' && /^(true|false)$/i.test(value)) return value.toLowerCase() === 'true';
  throw new ScimError(400, 'active must be a boolean', 'invalidValue');
}

function emailOf(value: string | null) {
  if (!value) return null;
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value)) throw new ScimError(400, 'Invalid email', 'invalidValue');
  return normalizeEmail(value);
}
