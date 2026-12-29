import { z } from 'zod';
import { proofFields, proofOf } from './fresh-auth.ts';
import { hasDuty } from './duties.ts';
import { purposes } from '@pin/core';
import { clientRules } from '@pin/privacy';
import type { Context } from './context.ts';
import { requireValue, type Actor } from './store.ts';
import { PrivacyRules, rulesSchema } from './privacy-rules.ts';
import { uploadBody } from './body-limits.ts';
import { companyAvailable } from './company-pii.ts';
import { approvedServices } from './remote-pii.ts';

/** Admins and the privacy role manage the glossary. Defensive: roles are added elsewhere. */
// The privacy duty is held in `roles` alongside a base role, so check it the same way retention does.
export const canManagePrivacy = (actor: Actor) => actor.role === 'admin' || hasDuty(actor, 'privacy');

const saveBody = z
  .object({
    rules: rulesSchema,
    reason: z.string().min(3).max(2000),
    ...proofFields,
    expectedVersion: z.number().int().min(0).optional(),
  })
  .strict();

export function privacyRoutes(c: Context) {
  const rules = new PrivacyRules(c.store);
  const options = (actor: Actor) => ({
    companyAvailable: companyAvailable(c.config, actor.workspace),
    remoteServices: approvedServices(c.config.piiServices, actor).map(({ id, label }) => ({ id, label })),
  });

  c.app.get('/api/v1/privacy/screening', async req => {
    const actor = await c.auth.actor(req);
    // The plaintext glossary is for the people who manage it, not for API keys or devices acting for them.
    requireValue(canManagePrivacy(actor) && actor.credentialKind === 'session', 'Privacy admin session required', 403);
    const { salt: _salt, ...stored } = await rules.load(actor);
    return { ...stored, ...options(actor) };
  });

  c.app.put('/api/v1/privacy/screening', uploadBody, async req => {
    const actor = await c.auth.actor(req);
    requireValue(canManagePrivacy(actor) && actor.credentialKind === 'session', 'Privacy admin session required', 403);
    const b = saveBody.parse(c.body(req));
    await c.auth.requireFreshAuth(actor, proofOf(b), purposes.privacyScreening());
    if (b.rules.chat) {
      requireValue(b.expectedVersion !== undefined, 'Reload the latest rules before changing chat detection.', 409);
      if (b.rules.chat.detector === 'remote')
        requireValue(
          options(actor).remoteServices.some(s => s.id === b.rules.chat?.serviceId),
          'Select a separate detector provisioned for this workspace.',
          409,
        );
      if (b.rules.chat.detector === 'company')
        requireValue(
          companyAvailable(c.config, actor.workspace),
          'The Pin server detector is not provisioned for this workspace.',
          409,
        );
    }
    const { salt: _salt, ...saved } = await rules.save(actor, b.rules, b.reason, b.expectedVersion);
    return { ...saved, ...options(actor) };
  });

  // Members get the glossary only as salted hashes; the server screens again with the plaintext terms.
  c.app.get('/api/v1/privacy/screening/client-rules', async req => {
    const actor = await c.auth.actor(req, 'runs:read');
    const stored = await rules.load(actor);
    return { version: stored.version, rules: clientRules(stored.rules, stored.salt) };
  });
}
