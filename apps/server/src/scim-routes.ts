import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { Context } from './context.ts';
import { scimClient, scimTokenRoutes } from './scim-tokens.ts';
import { ScimUsers } from './scim-users.ts';
import { scimGroupRoutes } from './scim-groups.ts';
import { groupResourceSchema, groupType } from './scim-group-model.ts';
import { ScimError, errorBody, listResponse, schemas, userResource } from './scim-model.ts';
import type { RecordData } from './store.ts';

const scimType = 'application/scim+json';

/**
 * SCIM 2.0 provisioning (RFC 7643/7644), the subset Microsoft Entra ID and Okta use: Users and Groups with filter,
 * create, replace, patch and delete, plus the discovery resources. Groups grant what an administrator sets in Pin.
 */
export function scimRoutes(c: Context) {
  scimTokenRoutes(c);
  void c.app.register(async scope => scimScope(c, scope), { prefix: '/scim/v2' });
}

async function scimScope(c: Context, app: FastifyInstance) {
  const users = new ScimUsers(c);
  app.addContentTypeParser(/^application\/scim\+json/, { parseAs: 'string' }, (_req, body, done) => {
    try {
      done(null, body ? JSON.parse(body as string) : {});
    } catch {
      done(new ScimError(400, 'Request body is not JSON', 'invalidSyntax'), undefined);
    }
  });
  app.setErrorHandler((error: any, req, reply) => {
    // A unique-index race (two creates of one userName) is a uniqueness conflict, not a failure.
    const unique = error.code === '23505';
    const status = error instanceof ScimError ? error.statusCode : unique ? 409 : (error.statusCode ?? 500);
    const detail = unique ? 'userName is already in use' : status === 500 ? 'Provisioning failed' : error.message;
    if (status === 500) req.log.error({ err: error }, 'SCIM request failed');
    void reply
      .status(status)
      .type(scimType)
      .send(errorBody(status, detail, unique ? 'uniqueness' : error.scimType));
  });
  const base = (req: FastifyRequest) =>
    (req.server.config.publicUrl ?? `${req.protocol}://${req.headers.host}`).replace(/\/$/, '');
  const send = (reply: FastifyReply, body: unknown, status = 200) => reply.status(status).type(scimType).send(body);
  const body = (req: FastifyRequest) => {
    if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body))
      throw new ScimError(400, 'JSON object required', 'invalidSyntax');
    return req.body as RecordData;
  };

  app.get('/Users', async (req, reply) => {
    const client = await scimClient(c, req);
    const page = await users.list(client, req.query as RecordData);
    return send(
      reply,
      listResponse(
        page.users.map(u => userResource(u, base(req))),
        page.total,
        page.startIndex,
      ),
    );
  });
  app.get('/Users/:id', async (req, reply) => {
    const client = await scimClient(c, req);
    return send(reply, userResource(await users.get(client, (req.params as RecordData).id), base(req)));
  });
  app.post('/Users', async (req, reply) => {
    const client = await scimClient(c, req);
    return send(reply, userResource(await users.create(client, body(req)), base(req)), 201);
  });
  app.put('/Users/:id', async (req, reply) => {
    const client = await scimClient(c, req);
    const user = await users.replace(client, (req.params as RecordData).id, body(req));
    return send(reply, userResource(user, base(req)));
  });
  app.patch('/Users/:id', async (req, reply) => {
    const client = await scimClient(c, req);
    const user = await users.patch(client, (req.params as RecordData).id, body(req));
    return send(reply, userResource(user, base(req)));
  });
  app.delete('/Users/:id', async (req, reply) => {
    const client = await scimClient(c, req);
    await users.remove(client, (req.params as RecordData).id);
    return reply.status(204).send();
  });
  scimGroupRoutes(c, app, { send, base, body });
  app.get('/ServiceProviderConfig', async (req, reply) => send(reply, serviceProviderConfig(base(req))));
  app.get('/ResourceTypes', async (req, reply) =>
    send(reply, listResponse([userType(base(req)), groupType(base(req))], 2, 1)),
  );
  app.get('/Schemas', async (_req, reply) => send(reply, listResponse([userSchema, groupResourceSchema], 2, 1)));
}

const serviceProviderConfig = (base: string) => ({
  schemas: ['urn:ietf:params:scim:schemas:core:2.0:ServiceProviderConfig'],
  patch: { supported: true },
  bulk: { supported: false, maxOperations: 0, maxPayloadSize: 0 },
  filter: { supported: true, maxResults: 200 },
  changePassword: { supported: false },
  sort: { supported: false },
  etag: { supported: false },
  authenticationSchemes: [
    {
      type: 'oauthbearertoken',
      name: 'Bearer token',
      description: 'A per-workspace SCIM token an administrator creates in Pin',
      primary: true,
    },
  ],
  meta: { resourceType: 'ServiceProviderConfig', location: `${base}/scim/v2/ServiceProviderConfig` },
});

const userType = (base: string) => ({
  schemas: ['urn:ietf:params:scim:schemas:core:2.0:ResourceType'],
  id: 'User',
  name: 'User',
  endpoint: '/Users',
  schema: schemas.user,
  meta: { resourceType: 'ResourceType', location: `${base}/scim/v2/ResourceTypes/User` },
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

const userSchema = {
  schemas: ['urn:ietf:params:scim:schemas:core:2.0:Schema'],
  id: schemas.user,
  name: 'User',
  description: 'The User attributes Pin keeps; others are accepted and not stored',
  attributes: [
    attribute('userName', { required: true, uniqueness: 'server' }),
    attribute('name', {
      type: 'complex',
      subAttributes: [attribute('givenName'), attribute('familyName'), attribute('formatted')],
    }),
    attribute('displayName'),
    attribute('emails', {
      type: 'complex',
      multiValued: true,
      subAttributes: [attribute('value'), attribute('type'), attribute('primary', { type: 'boolean' })],
    }),
    attribute('active', { type: 'boolean' }),
  ],
  meta: { resourceType: 'Schema' },
};
