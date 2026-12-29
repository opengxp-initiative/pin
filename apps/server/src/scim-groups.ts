import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Context } from './context.ts';
import { Groups, type Group } from './group-store.ts';
import { rootLogger } from './logging.ts';
import { scimClient, type ScimClient } from './scim-tokens.ts';
import {
  applyGroupPatch,
  groupFromResource,
  groupResource,
  parseGroupFilter,
  type GroupFields,
} from './scim-group-model.ts';
import { ScimError, listResponse } from './scim-model.ts';
import type { Db, RecordData } from './store.ts';

const maxPage = 200;

type Io = {
  send: (reply: FastifyReply, body: unknown, status?: number) => FastifyReply;
  base: (req: FastifyRequest) => string;
  body: (req: FastifyRequest) => RecordData;
};

/** `/scim/v2/Groups`, registered inside the SCIM scope so it shares the token check, parser and error shape. */
export function scimGroupRoutes(c: Context, app: FastifyInstance, io: Io) {
  const groups = new ScimGroups(c);
  const id = (req: FastifyRequest) => (req.params as RecordData).id as string;
  const render = (req: FastifyRequest, group: Group) => groupResource(group, io.base(req), withMembers(req));
  app.get('/Groups', async (req, reply) => {
    const page = await groups.list(await scimClient(c, req), req.query as RecordData);
    return io.send(
      reply,
      listResponse(
        page.groups.map(g => render(req, g)),
        page.total,
        page.startIndex,
      ),
    );
  });
  app.get('/Groups/:id', async (req, reply) =>
    io.send(reply, render(req, await groups.get(await scimClient(c, req), id(req)))),
  );
  app.post('/Groups', async (req, reply) => {
    const group = await groups.create(await scimClient(c, req), io.body(req));
    return io.send(reply, render(req, group), 201);
  });
  app.put('/Groups/:id', async (req, reply) => {
    const client = await scimClient(c, req);
    const group = await groups.change(client, id(req), () => groupFromResource(io.body(req)));
    return io.send(reply, render(req, group));
  });
  app.patch('/Groups/:id', async (req, reply) => {
    const client = await scimClient(c, req);
    const group = await groups.change(client, id(req), current => applyGroupPatch(current, io.body(req)));
    return io.send(reply, render(req, group));
  });
  app.delete('/Groups/:id', async (req, reply) => {
    await groups.remove(await scimClient(c, req), id(req));
    return reply.status(204).send();
  });
}

/**
 * SCIM Groups against Pin's group records with `source: 'scim'`. A client sees only provisioned groups of its own
 * workspace, and only users SCIM manages can become members: others are ignored and logged by count and id, so a
 * SCIM token cannot hand Pin-managed accounts the grants an administrator set on the group.
 */
export class ScimGroups {
  private groups: Groups;
  constructor(private c: Context) {
    this.groups = new Groups(c.store);
  }

  async list(client: ScimClient, query: RecordData) {
    const filter = parseGroupFilter(query.filter);
    const startIndex = Math.max(1, Number(query.startIndex) || 1);
    const count = Math.min(maxPage, Math.max(0, Number(query.count ?? maxPage) || 0));
    const matches = (await this.c.store.list('group', client)).filter(
      g => g.source === 'scim' && !g.deletedAt && (!filter || same(g[filter.attribute], filter.value)),
    ) as Group[];
    return { groups: matches.slice(startIndex - 1, startIndex - 1 + count), total: matches.length, startIndex };
  }

  async get(client: ScimClient, id: string, tx?: Db) {
    const group = await this.groups.get(client, id, tx);
    if (group?.source !== 'scim') throw new ScimError(404, 'Group not found');
    return group;
  }

  async create(client: ScimClient, body: RecordData) {
    const fields = groupFromResource(body);
    return this.c.store.exclusive(async tx => {
      await this.requireFreeName(client, fields.displayName, tx);
      const members = await this.provisioned(client, [], fields.members, tx);
      const group = Groups.fresh(client, {
        ...asGroupFields(fields, members),
        source: 'scim',
        scimClient: client.clientName,
      });
      const details = { source: 'scim', members: members.length, client: client.clientName };
      return this.groups.save(client, group, 'group.created', details, tx);
    });
  }

  async change(client: ScimClient, id: string, next: (current: GroupFields) => GroupFields) {
    return this.c.store.exclusive(async tx => {
      const group = await this.get(client, id, tx);
      const current = { displayName: group.name, externalId: group.externalId ?? null, members: group.members };
      const after = next(current);
      if (after.displayName.toLowerCase() !== group.name.toLowerCase())
        await this.requireFreeName(client, after.displayName, tx);
      const members = await this.provisioned(client, group.members, after.members, tx);
      const renamed = await this.rename(client, group, after, tx);
      return this.setMembers(client, renamed, members, tx);
    });
  }

  private async rename(client: ScimClient, group: Group, after: GroupFields, tx: Db) {
    if (after.displayName === group.name && after.externalId === (group.externalId ?? null)) return group;
    const next = { ...group, name: after.displayName, externalId: after.externalId };
    const details = { renamed: after.displayName !== group.name, client: client.clientName };
    return this.groups.save(client, next, 'group.changed', details, tx);
  }

  private async setMembers(client: ScimClient, group: Group, members: string[], tx: Db) {
    const before = new Set(group.members);
    const after = new Set(members);
    const added = members.filter(m => !before.has(m));
    const removed = group.members.filter(m => !after.has(m));
    if (!added.length && !removed.length) return group;
    const details = { added, removed, members: members.length, client: client.clientName };
    return this.groups.save(client, { ...group, members }, 'group.members-changed', details, tx);
  }

  async remove(client: ScimClient, id: string) {
    await this.c.store.exclusive(async tx => {
      const group = await this.get(client, id, tx);
      await this.groups.remove(client, group, { client: client.clientName }, tx);
    });
  }

  /** Keeps current members and the wanted ones SCIM manages in this workspace; the rest are ignored and logged. */
  private async provisioned(client: ScimClient, current: string[], wanted: string[], tx: Db) {
    const kept = new Set(current);
    const fresh = wanted.filter(id => !kept.has(id));
    const people = await this.groups.people(client, fresh, tx);
    const ignored = fresh.filter(id => !people.get(id)?.scim);
    if (ignored.length)
      rootLogger()?.warn(
        { workspace: client.workspace, client: client.clientName, ignored: ignored.length, ids: ignored.slice(0, 20) },
        'SCIM group members ignored: not users provisioned by SCIM in this workspace',
      );
    const skip = new Set(ignored);
    return wanted.filter(id => !skip.has(id));
  }

  private async requireFreeName(client: ScimClient, name: string, tx: Db) {
    if (await this.groups.named(client, name, tx, 'scim'))
      throw new ScimError(409, 'displayName is already in use', 'uniqueness');
  }
}

const same = (value: unknown, wanted: string) => String(value ?? '').toLowerCase() === wanted.toLowerCase();

const withMembers = (req: FastifyRequest) =>
  !String((req.query as RecordData).excludedAttributes ?? '')
    .toLowerCase()
    .split(',')
    .some(attribute => attribute.trim() === 'members');

const asGroupFields = (f: GroupFields, members: string[]) => ({
  name: f.displayName,
  externalId: f.externalId,
  members,
});
