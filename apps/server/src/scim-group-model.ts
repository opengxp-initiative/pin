import type { Group } from './group-store.ts';
import { ScimError, schemas } from './scim-model.ts';
import type { RecordData } from './store.ts';

export const groupSchema = 'urn:ietf:params:scim:schemas:core:2.0:Group';

/** The SCIM Group subset Pin keeps (RFC 7643 §4.2): displayName, externalId and members (Pin user ids). */
export type GroupFields = { displayName: string; externalId: string | null; members: string[] };

export function groupResource(group: Group, base: string, withMembers = true) {
  return {
    schemas: [groupSchema],
    id: group.id,
    displayName: group.name,
    ...(group.externalId && { externalId: group.externalId }),
    ...(withMembers && {
      members: group.members.map(id => ({ value: id, $ref: `${base}/scim/v2/Users/${id}`, type: 'User' })),
    }),
    meta: {
      resourceType: 'Group',
      created: group.createdAt,
      lastModified: group.updatedAt ?? group.createdAt,
      location: `${base}/scim/v2/Groups/${group.id}`,
    },
  };
}

/** Reads a POST or PUT body. */
export function groupFromResource(body: RecordData): GroupFields {
  const displayName = text(body.displayName);
  if (!displayName) throw new ScimError(400, 'displayName is required', 'invalidValue');
  return { displayName, externalId: text(body.externalId), members: memberIds(body.members ?? []) };
}

/** Applies a PatchOp to a group: members add, remove and replace, and displayName or externalId replace. */
export function applyGroupPatch(current: GroupFields, body: RecordData): GroupFields {
  if (!Array.isArray(body.schemas) || !body.schemas.includes(schemas.patch) || !Array.isArray(body.Operations))
    throw new ScimError(400, 'Expected a SCIM PatchOp with Operations', 'invalidSyntax');
  const next = { ...current, members: [...current.members] };
  for (const operation of body.Operations as RecordData[]) {
    const op = String(operation?.op ?? '').toLowerCase();
    if (!['add', 'replace', 'remove'].includes(op)) throw new ScimError(400, 'Unsupported patch op', 'invalidSyntax');
    if (operation.path) applyPath(next, op, String(operation.path), operation.value);
    else if (op !== 'remove' && operation.value && typeof operation.value === 'object')
      for (const [key, value] of Object.entries(operation.value)) applyPath(next, op, key, value);
    else throw new ScimError(400, 'A patch without a path needs an object value', 'invalidSyntax');
  }
  if (!next.displayName) throw new ScimError(400, 'displayName cannot be removed', 'mutability');
  return next;
}

/** Supports `displayName eq "…"` and `externalId eq "…"`, the filters Entra ID and Okta send to match groups. */
export function parseGroupFilter(filter: unknown) {
  if (filter === undefined || filter === '') return undefined;
  const match = /^\s*(displayName|externalId)\s+eq\s+"((?:[^"\\]|\\.)*)"\s*$/i.exec(String(filter));
  if (!match) throw new ScimError(400, 'Only displayName eq and externalId eq filters are supported', 'invalidFilter');
  const attribute = match[1].toLowerCase() === 'displayname' ? ('name' as const) : ('externalId' as const);
  return { attribute, value: match[2].replace(/\\(.)/g, '$1') };
}

function applyPath(f: GroupFields, op: string, rawPath: string, value: unknown) {
  const path = rawPath.replace(/^urn:ietf:params:scim:schemas:core:2\.0:Group:/i, '');
  const one = /^members\[\s*value\s+eq\s+"((?:[^"\\]|\\.)*)"\s*\]$/i.exec(path);
  if (one && op === 'remove') f.members = f.members.filter(id => id !== one[1].replace(/\\(.)/g, '$1'));
  else if (path.toLowerCase() === 'members') f.members = changed(f.members, op, value);
  else if (path.toLowerCase() === 'displayname') f.displayName = op === 'remove' ? '' : (text(value) ?? '');
  else if (path.toLowerCase() === 'externalid') f.externalId = op === 'remove' ? null : text(value);
  else throw new ScimError(400, `Unsupported patch path for a group: ${path.slice(0, 80)}`, 'invalidPath');
}

function changed(current: string[], op: string, value: unknown) {
  // A remove without a value empties the group (RFC 7644 §3.5.2.2).
  if (op === 'remove' && value === undefined) return [];
  const ids = memberIds(value);
  if (op === 'replace') return ids;
  const given = new Set(ids);
  if (op === 'remove') return current.filter(id => !given.has(id));
  const have = new Set(current);
  return [...current, ...ids.filter(id => !have.has(id))];
}

function memberIds(value: unknown): string[] {
  if (!Array.isArray(value)) throw new ScimError(400, 'members must be a list', 'invalidValue');
  if (value.length > 10000) throw new ScimError(400, 'Too many members in one request', 'tooMany');
  const ids = value.map(member => text((member as RecordData)?.value));
  if (ids.some(id => !id)) throw new ScimError(400, 'Every member needs a value', 'invalidValue');
  return [...new Set(ids as string[])];
}

function text(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed.length > 300) throw new ScimError(400, 'SCIM attribute too long', 'invalidValue');
  return trimmed || null;
}

export const groupType = (base: string) => ({
  schemas: ['urn:ietf:params:scim:schemas:core:2.0:ResourceType'],
  id: 'Group',
  name: 'Group',
  endpoint: '/Groups',
  schema: groupSchema,
  meta: { resourceType: 'ResourceType', location: `${base}/scim/v2/ResourceTypes/Group` },
});

const attribute = (name: string, extra: RecordData = {}) => ({
  name,
  type: 'string',
  multiValued: false,
  required: false,
  caseExact: false,
  mutability: 'readWrite',
  returned: 'default',
  uniqueness: 'none',
  ...extra,
});

export const groupResourceSchema = {
  schemas: ['urn:ietf:params:scim:schemas:core:2.0:Schema'],
  id: groupSchema,
  name: 'Group',
  description: 'Groups whose members gain the duties and areas an administrator grants in Pin',
  attributes: [
    attribute('displayName', { required: true, uniqueness: 'server' }),
    attribute('members', {
      type: 'complex',
      multiValued: true,
      subAttributes: [attribute('value', { mutability: 'immutable' }), attribute('$ref', { type: 'reference' })],
    }),
  ],
  meta: { resourceType: 'Schema' },
};
