import type { AdminChange } from '../../adminChange';
import type { GroupRules } from './rules';

export interface GroupGrants {
  roles: string[];
  adminAreas: string[];
}
export interface GroupSummary {
  id: string;
  name: string;
  source: 'scim' | 'manual';
  memberCount: number;
  grants: GroupGrants;
  policy: GroupRules | null;
}
export interface GroupMember {
  id: string;
  name: string;
  active: boolean;
}
export interface GroupDetailView extends GroupSummary {
  externalId: string | null;
  viewerIsMember: boolean;
  members: { items: GroupMember[]; next?: string };
}
export interface GroupPage {
  items: GroupSummary[];
  next?: string;
  total: number;
}

export const duties = [
  { id: 'privacy', label: 'Privacy', note: 'Data requests and retention settings' },
  { id: 'legal', label: 'Legal', note: 'Legal holds' },
  { id: 'qa', label: 'QA reviewer', note: 'Audit trail review and sign-off' },
];
export const areas = [
  { id: 'people', label: 'People', note: 'Members, duty roles and groups' },
  { id: 'security', label: 'Security', note: 'Sign-in, identity providers, provisioning' },
  { id: 'models', label: 'Models', note: 'Model access and the model registry' },
  { id: 'budgets', label: 'Budgets', note: 'Budgets and teams' },
  { id: 'quality', label: 'Quality', note: 'Use cases, test sets, IQ/OQ' },
  { id: 'integrations', label: 'Integrations', note: 'API keys, MCP, email, webhooks' },
];

const label = (list: { id: string; label: string }[], id: string) => list.find(item => item.id === id)?.label ?? id;

/** "QA reviewer · Budgets", or "Nothing yet" when a group grants nothing. */
export function grantSummary(grants: GroupGrants) {
  const names = [...grants.roles.map(id => label(duties, id)), ...grants.adminAreas.map(id => label(areas, id))];
  return names.length ? names.join(' · ') : 'Grants nothing yet';
}

export const sourceLabel = (source: GroupSummary['source']) =>
  source === 'scim' ? 'From identity provider' : 'Made here';

const path = (id: string) => `/admin/groups/${encodeURIComponent(id)}`;

export const createChange = (name: string, onSaved: (result: unknown) => void): AdminChange => ({
  method: 'POST',
  path: '/admin/groups',
  label: `Create group “${name}”`,
  body: { name },
  notice: 'Group created.',
  onSaved,
});

export const grantsChange = (group: GroupSummary, grants: GroupGrants): AdminChange => ({
  method: 'PUT',
  path: path(group.id),
  label: `Save what “${group.name}” grants`,
  body: { grants },
  notice: 'Grants saved. Members have them from their next action.',
});

export const renameChange = (group: GroupSummary, name: string): AdminChange => ({
  method: 'PUT',
  path: path(group.id),
  label: `Rename “${group.name}” to “${name}”`,
  body: { name },
  notice: 'Group renamed.',
});

export const membersChange = (group: GroupSummary, add: string[], remove: string[], who: string): AdminChange => ({
  method: 'POST',
  path: `${path(group.id)}/members`,
  label: add.length ? `Add ${who} to “${group.name}”` : `Remove ${who} from “${group.name}”`,
  body: add.length ? { add } : { remove },
  notice: add.length ? 'Member added.' : 'Member removed.',
});

export const deleteChange = (group: GroupSummary, onSaved: () => void): AdminChange => ({
  method: 'DELETE',
  path: path(group.id),
  label: `Delete “${group.name}”`,
  body: {},
  notice: 'Group deleted. Its members no longer have its grants.',
  onSaved,
});
