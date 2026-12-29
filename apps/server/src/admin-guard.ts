import type { FastifyRequest } from 'fastify';
import { proofFields, proofOf } from './fresh-auth.ts';
import { adminBodyDigest, purposes } from '@pin/core';
import { z } from 'zod';
import { Context } from './context.ts';
import { requireAdministrator, type AdminArea } from './admin-areas.ts';

/** Every administrator change carries a reason and the administrator's password again. */
export const confirmation = {
  reason: z.string().trim().min(3).max(2000),
  ...proofFields,
};

/**
 * Administrator session for reading administration state: a full administrator, or a holder of `area` when given.
 * Without an area only a full administrator passes.
 */
export async function adminReader(c: Context, req: FastifyRequest, area?: AdminArea) {
  // Full administrators carry policy:write; an area holder's base role may not, so the area itself is the check.
  const actor = await c.auth.actor(req, area ? undefined : 'policy:write');
  requireAdministrator(actor, area);
  return actor;
}

/** Administrator session, a body checked against `shape` (plus reason and password), and fresh reauthentication. */
export async function adminWriter<T extends z.ZodRawShape>(
  c: Context,
  req: FastifyRequest,
  shape: T,
  area?: AdminArea,
) {
  const actor = await adminReader(c, req, area);
  const schema = z.object({ ...shape, ...confirmation }).strict();
  const raw = c.body(req);
  const body = schema.parse(raw) as z.infer<z.ZodObject<T>> & {
    reason: string;
    password?: string;
    proof?: any;
  };
  // An SSO step-up ticket is bound to this exact admin change: method, path and the body as received.
  const path = req.url.split('?')[0];
  const purpose = purposes.adminChange(req.method, path, await adminBodyDigest(raw));
  const fresh = await c.auth.requireFreshAuth(actor, proofOf(body), purpose);
  return { actor, body, fresh };
}
