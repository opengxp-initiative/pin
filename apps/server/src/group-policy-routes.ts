import { z } from 'zod';
import { adminWriter } from './admin-guard.ts';
import type { Context } from './context.ts';
import { hasRules, type GroupRules } from './group-policy.ts';
import type { Groups } from './group-store.ts';
import { routeKey } from './registry-model.ts';
import { requireValue, type Actor, type Db } from './store.ts';

const tools = ['documents.read', 'documents.analyze', 'documents.write', 'apps.lookup', 'apps.write', 'apps.browser'];
const presets = ['general', 'completeness', 'application'];
const rulesShape = z
  .object({
    models: z.array(routeKey).max(50).optional(),
    tools: z.array(z.enum(tools)).max(tools.length).optional(),
    presets: z.array(z.enum(presets)).max(presets.length).optional(),
    localOnly: z.boolean().optional(),
  })
  .strict();

/**
 * Model and tool rules for a group (group-policy.ts): the models area sets them, `null` clears them. Rules only
 * narrow the workspace policy; an area holder never changes the rules of a group they belong to.
 */
export function groupPolicyRoutes(c: Context, groups: Groups) {
  c.app.put('/api/v1/admin/groups/:id/policy', async req => {
    const { actor, body } = await adminWriter(c, req, { policy: rulesShape.nullable() }, 'models');
    return c.store.exclusive(tx => setRules(groups, actor, c.params(req).id, body.policy, body.reason, tx));
  });
}

async function setRules(groups: Groups, actor: Actor, id: string, rules: GroupRules | null, reason: string, tx: Db) {
  const group = await groups.get(actor, id, tx);
  requireValue(group, 'Group not found', 404);
  requireValue(
    actor.role === 'admin' || !group.members.includes(actor.id),
    'You cannot change the rules of a group you belong to',
    403,
  );
  const { policy: previous, ...rest } = group;
  const next = rules && hasRules(rules) ? rules : undefined;
  const updated = next ? { ...rest, policy: next } : rest;
  const details = { previous: previous ?? null, policy: next ?? null, reason };
  const saved = await groups.save(actor, updated as typeof group, 'group.policy-changed', details, tx);
  return { id: group.id, policy: saved.policy ?? null };
}
