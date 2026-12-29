import type { FastifyRequest } from 'fastify';
import type { Context } from './context.ts';
import { holdsArea, requireAdministrator } from './admin-areas.ts';
import { adminWriter } from './admin-guard.ts';
import { bulkArea, bulkShape, runBulk, type BulkBody } from './people-bulk.ts';
import { personDetail } from './people-detail.ts';
import { listPeople, personQuery } from './people-query.ts';

/**
 * The people directory: a searchable, paged list, one person's detail, and one confirmed bulk change. Reads are open
 * to the people and budgets areas; every request checks the caller's own record on the server.
 */
export function peopleDirectoryRoutes(c: Context) {
  c.app.get('/api/v1/admin/people', async req => {
    const actor = await directoryReader(c, req);
    return listPeople(c, actor, personQuery.parse(req.query ?? {}));
  });
  c.app.get('/api/v1/admin/people/:userId', async req => {
    const actor = await directoryReader(c, req);
    return personDetail(c, actor, c.params(req).userId);
  });
  c.app.post('/api/v1/admin/people/bulk', async req => {
    const { actor, body } = await adminWriter(c, req, bulkShape, bulkArea(c.body(req)));
    return runBulk(c, actor, body as BulkBody);
  });
}

/** A signed-in administrator holding the people or the budgets area. */
async function directoryReader(c: Context, req: FastifyRequest) {
  const actor = await c.auth.actor(req);
  requireAdministrator(actor, holdsArea(actor, 'people') ? 'people' : 'budgets');
  return actor;
}
