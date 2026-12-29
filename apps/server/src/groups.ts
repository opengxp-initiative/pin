import { z } from 'zod';
import { adminReader, adminWriter } from './admin-guard.ts';
import { adminAreas, holdsArea, requireAdministrator } from './admin-areas.ts';
import type { Context } from './context.ts';
import { dutyRoles } from './duties.ts';
import {
  requireManual,
  requireMayChangeRuleMembers,
  requireMayManage,
  requireNotJoiningSelf,
  requireNotOwnGrants,
} from './group-rules.ts';
import { groupPolicyRoutes } from './group-policy-routes.ts';
import { Groups, changedMembers, type Group } from './group-store.ts';
import { requireValue, type Actor, type Db, type RecordData } from './store.ts';

const groupName = z.string().trim().min(1).max(120);
const grants = z
  .object({
    roles: z.array(z.enum(dutyRoles)).max(dutyRoles.length).optional(),
    adminAreas: z.array(z.enum(adminAreas)).max(adminAreas.length).optional(),
  })
  .strict();
const userIds = z.array(z.string().min(1).max(200)).max(500).optional();
const pageQuery = z.object({
  query: z.string().max(120).optional(),
  cursor: z.string().max(500).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
});
const detailQuery = pageQuery.extend({ memberQuery: z.string().max(120).optional() });

/**
 * Groups grant duty roles and administration areas to their members (effective at the next request, see
 * group-grants.ts). People administrators manage groups that grant duties; groups that grant areas are a full
 * administrator's. SCIM Groups (scim-groups.ts) provision members of `source: 'scim'` groups.
 */
export function groupRoutes(c: Context) {
  const groups = new Groups(c.store);
  const app = c.app;
  groupPolicyRoutes(c, groups);
  app.get('/api/v1/admin/groups', async req => {
    const actor = await groupReader(c, req);
    const page = await groups.page(actor, pageQuery.parse(req.query));
    return { ...page, items: page.items.map(summary) };
  });
  app.get('/api/v1/admin/groups/:id', async req => {
    const actor = await groupReader(c, req);
    const group = await groups.get(actor, c.params(req).id);
    requireValue(group, 'Group not found', 404);
    return detail(groups, actor, group, detailQuery.parse(req.query));
  });
  app.post('/api/v1/admin/groups', async req => {
    const { actor, body } = await adminWriter(c, req, { name: groupName }, 'people');
    return c.store.exclusive(async tx => {
      await requireFreeName(groups, actor, body.name, tx);
      const group = Groups.fresh(actor, { name: body.name, source: 'manual' });
      return summary(await groups.save(actor, group, 'group.created', { source: 'manual', reason: body.reason }, tx));
    });
  });
  app.put('/api/v1/admin/groups/:id', async req => {
    const shape = { name: groupName.optional(), grants: grants.optional() };
    const { actor, body } = await adminWriter(c, req, shape, 'people');
    return c.store.exclusive(tx => change(groups, actor, c.params(req).id, body, tx));
  });
  app.post('/api/v1/admin/groups/:id/members', async req => {
    const { actor, body } = await adminWriter(c, req, { add: userIds, remove: userIds }, 'people');
    return c.store.exclusive(tx => changeMembers(groups, actor, c.params(req).id, body, tx));
  });
  app.delete('/api/v1/admin/groups/:id', async req => {
    const { actor, body } = await adminWriter(c, req, {}, 'people');
    return c.store.exclusive(async tx => {
      const group = await requireGroup(groups, actor, c.params(req).id, tx);
      requireManual(group, 'Deleting and the members');
      requireMayManage(actor, group);
      requireMayChangeRuleMembers(actor, group, group.members.includes(actor.id) ? [actor.id] : []);
      await groups.remove(actor, group, { reason: body.reason }, tx);
      return { id: group.id, deleted: true };
    });
  });
}

/** People administrators manage groups; models administrators read them to set their model and tool rules. */
async function groupReader(c: Context, req: Parameters<typeof adminReader>[1]) {
  const actor = await c.auth.actor(req);
  requireAdministrator(actor, holdsArea(actor, 'people') ? 'people' : 'models');
  return actor;
}

type ChangeBody = { name?: string; grants?: z.infer<typeof grants>; reason: string };

async function change(groups: Groups, actor: Actor, id: string, body: ChangeBody, tx: Db) {
  const group = await requireGroup(groups, actor, id, tx);
  const next = body.grants && {
    ...(body.grants.roles?.length && { roles: dutyRoles.filter(d => body.grants!.roles!.includes(d)) }),
    ...(body.grants.adminAreas?.length && { adminAreas: adminAreas.filter(a => body.grants!.adminAreas!.includes(a)) }),
  };
  requireMayManage(actor, group, next);
  if (next) requireNotOwnGrants(actor, group);
  const renamed = body.name !== undefined && body.name !== group.name;
  if (renamed) {
    requireManual(group, 'The name and members');
    await requireFreeName(groups, actor, body.name!, tx, group.id);
  }
  const updated = { ...group, ...(renamed && { name: body.name! }), ...(next && { grants: next }) };
  const details = { renamed, previous: group.grants, grants: updated.grants, reason: body.reason };
  return summary(await groups.save(actor, updated, 'group.changed', details, tx));
}

async function changeMembers(groups: Groups, actor: Actor, id: string, body: RecordData, tx: Db) {
  const group = await requireGroup(groups, actor, id, tx);
  requireManual(group, 'The name and members');
  requireMayManage(actor, group);
  const { members, added, removed } = changedMembers(group.members, body.add ?? [], body.remove ?? []);
  requireNotJoiningSelf(actor, group, added);
  requireMayChangeRuleMembers(actor, group, removed);
  const people = await groups.people(actor, added, tx);
  const unknown = added.filter(userId => !people.get(userId)?.active);
  requireValue(!unknown.length, `${unknown.length} of the people to add are not active members of this workspace`, 404);
  const details = { added, removed, members: members.length, reason: body.reason };
  const saved = await groups.save(actor, { ...group, members }, 'group.members-changed', details, tx);
  return { ...summary(saved), added: added.length, removed: removed.length };
}

async function detail(groups: Groups, actor: Actor, group: Group, page: z.infer<typeof detailQuery>) {
  const { memberQuery: query, ...paging } = page;
  return {
    ...summary(group),
    externalId: group.externalId ?? null,
    viewerIsMember: group.members.includes(actor.id),
    members: await groups.memberPage(actor, group.members, { ...paging, query }),
  };
}

async function requireGroup(groups: Groups, actor: Actor, id: string, tx: Db) {
  const group = await groups.get(actor, id, tx);
  requireValue(group, 'Group not found', 404);
  return group;
}

async function requireFreeName(groups: Groups, actor: Actor, name: string, tx: Db, selfId?: string) {
  const taken = await groups.named(actor, name, tx);
  requireValue(!taken || taken.id === selfId, 'Another group already has this name', 409);
}

const summary = (group: Group) => ({
  id: group.id,
  name: group.name,
  source: group.source,
  memberCount: group.members.length,
  grants: { roles: group.grants.roles ?? [], adminAreas: group.grants.adminAreas ?? [] },
  policy: group.policy ?? null,
  updatedAt: group.updatedAt ?? group.createdAt,
});
