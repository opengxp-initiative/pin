import type { Policy } from '@pin/core';
import type { Context } from './context.ts';
import type { RecordData, Scope } from './store.ts';
import { revisionId as agentRevisionId } from './agent-model.ts';
import { resolveApproved } from './registry-model.ts';
import { isEligible } from './model-routing.ts';
import { ownerActor } from './schedule-delegation.ts';

export type Blocker = { reason: string };

/**
 * Everything that must still hold for an approved schedule to fire. Checked on every firing and on resume.
 * Doubt stops the schedule: the first failing condition is returned and nothing is repaired automatically.
 */
export async function checkConditions(c: Context, scope: Scope, head: RecordData, revision: RecordData, now: number) {
  const owner = await ownerActor(c, scope, head, now);
  if ('reason' in owner) return owner as Blocker;
  const agent = await c.store.get('agent', revision.agentId, scope);
  if (agent?.approvedVersion == null) return { reason: 'agent-retired' };
  if (agent.approvedVersion !== revision.agentVersion) return { reason: 'update-available' };
  const agentRevision = await c.store.get('agent-revision', agentRevisionId(agent.id, agent.approvedVersion), scope);
  if (!agentRevision) return { reason: 'agent-retired' };
  const policy = await c.auth.policy(scope);
  const missing = (agentRevision.tools as string[]).filter(tool => !policy.tools.includes(tool));
  if (missing.length && revision.requireTools) return { reason: 'tool-revoked' };
  if (agentRevision.model && !(await routeApproved(c, scope, agentRevision.model, policy))) return { reason: 'model' };
  return { actor: owner.actor, agent: agentRevision, droppedTools: missing };
}

async function routeApproved(c: Context, scope: Scope, model: string, policy: Policy) {
  try {
    return isEligible(await resolveApproved(c.store, scope, model), policy, c.config.testProvider);
  } catch {
    return false;
  }
}
