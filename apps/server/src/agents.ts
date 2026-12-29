import { z } from 'zod';
import type { FastifyRequest } from 'fastify';
import type { Context } from './context.ts';
import { id as newId, requireValue, type Actor, type Db, type Scope } from './store.ts';
import { resolveApproved } from './registry-model.ts';
import { requireAdmitted } from './model-routing.ts';
import { requireInstructionsFit, runLimits, systemPrompt } from '@pin/runtime-pi';
import {
  decisionBody,
  makeRevision,
  newHead,
  normalizeContent,
  pickContent,
  proposeBody,
  reviseBody,
  revisionId,
  view,
  type AgentContent,
} from './agent-model.ts';
import { proofFields, proofOf } from './fresh-auth.ts';
import { purposes } from '@pin/core';

/**
 * Agents are a mutable head plus one immutable `agent-revision` record per version,
 * following the use-case and model-route pattern. Runs only ever read the approved revision.
 */
export class Agents {
  constructor(private c: Context) {}

  routes() {
    const { app, auth, store } = this.c;
    app.get('/api/v1/agents', async req => {
      const actor = await auth.actor(req, 'runs:read');
      return this.listViews(actor);
    });
    app.post('/api/v1/agents', async req => {
      const actor = await this.proposerSession(req);
      const { reason, password, proof, ...content } = proposeBody.parse(this.c.body(req));
      await auth.requireFreshAuth(actor, proofOf({ password, proof }), purposes.agentPropose());
      return store.exclusive(tx => this.propose(actor, normalizeContent(content), reason, tx));
    });
    app.post('/api/v1/agents/:id/revisions', async req => {
      const actor = await this.proposerSession(req);
      const { reason, password, proof, ...changes } = reviseBody.parse(this.c.body(req));
      await auth.requireFreshAuth(actor, proofOf({ password, proof }), purposes.agentRevise(this.c.params(req).id));
      return store.exclusive(tx => this.revise(actor, this.c.params(req).id, changes, reason, tx));
    });
    app.post('/api/v1/agents/:id/decision', async req => {
      const actor = await auth.actor(req);
      requireValue(actor.credentialKind === 'session', 'Human session required', 403);
      const body = decisionBody.parse(this.c.body(req));
      // Withdrawal is the proposer's own act; the proposer check is in withdraw().
      if (body.decision !== 'withdraw') requireValue(decider(actor), 'Decision authority required', 403);
      await auth.requireFreshAuth(
        actor,
        proofOf(body),
        purposes.agentDecide(this.c.params(req).id, body.expectedVersion),
      );
      return store.exclusive(tx => this.decide(actor, this.c.params(req).id, body, tx));
    });
  }

  /**
   * Admins and deciders (gates:decide) see every version with its instructions, so they can review them.
   * Everyone else sees the approved revision of each agent without instructions, plus their own proposals.
   */
  async listViews(actor: Actor) {
    const all = decider(actor);
    const heads = new Map((await this.c.store.list('agent', actor)).map(head => [head.id, head]));
    const revisions = await this.c.store.list('agent-revision', actor);
    const visible = (rev: Record<string, any>) =>
      heads.has(rev.agentId) &&
      (all || rev.proposedBy === actor.id || heads.get(rev.agentId)!.approvedVersion === rev.version);
    return revisions
      .filter(visible)
      .sort((a, b) => a.name.localeCompare(b.name) || a.agentId.localeCompare(b.agentId) || a.version - b.version)
      .map(rev => view(heads.get(rev.agentId)!, rev, all || rev.proposedBy === actor.id));
  }

  /** Any human session holding agents:propose. API keys and delegations can never hold it. */
  private async proposerSession(req: FastifyRequest) {
    const actor = await this.c.auth.actor(req, 'agents:propose');
    requireValue(actor.credentialKind === 'session', 'Human session required', 403);
    return actor;
  }

  /** A proposal may not grant more than the proposer could use: policy tools and an approved, eligible route. */
  private async requireWithinPolicy(actor: Actor, content: AgentContent, tx: Db) {
    const policy = await this.c.auth.policy(actor, tx);
    const outside = content.tools.filter(tool => !policy.tools.includes(tool));
    requireValue(!outside.length, `Tools not permitted by workspace policy: ${outside.join(', ')}`, 403);
    if (!content.model) return;
    const route = await resolveApproved(this.c.store, actor, content.model, tx);
    requireAdmitted(route, policy, this.c.config.testProvider);
    requireValue(
      (content.maxOutputTokens ?? 0) <= route.maxOutputTokens,
      `Agent output cap exceeds the route's approved cap of ${route.maxOutputTokens} tokens`,
    );
    const limits = runLimits(route, content.maxOutputTokens);
    requireInstructionsFit(systemPrompt('agent', content.instructions, limits.maxOutputTokens), limits);
  }

  private async propose(actor: Actor, content: AgentContent, reason: string, tx: Db) {
    await this.requireWithinPolicy(actor, content, tx);
    const revision = makeRevision(actor, newId(), 1, content, reason);
    const head = newHead(revision, { status: 'proposed' });
    await this.c.store.put('agent-revision', revision, actor, tx);
    await this.c.store.put('agent', head, actor, tx);
    await this.c.store.event(actor, 'agent.proposed', summary(revision), undefined, tx);
    return view(head, revision, true);
  }

  private async revise(actor: Actor, agentId: string, changes: Partial<AgentContent>, reason: string, tx: Db) {
    const head = await this.head(agentId, actor, tx);
    const latest = await this.revision(agentId, head.latestVersion, actor, tx);
    this.requireReviser(actor, head, latest);
    const defined = Object.fromEntries(Object.entries(changes).filter(([, value]) => value !== undefined));
    const content = normalizeContent({ ...pickContent(latest), ...defined } as AgentContent);
    await this.requireWithinPolicy(actor, content, tx);
    const version = head.latestVersion + 1;
    const revision = makeRevision(actor, agentId, version, content, reason);
    const superseded = this.supersedePending(head, version);
    head.latestVersion = version;
    head.versions[version] = { status: 'proposed' };
    await this.c.store.put('agent-revision', revision, actor, tx);
    await this.c.store.put('agent', head, actor, tx);
    await this.c.store.event(
      actor,
      'agent.revision-proposed',
      { ...summary(revision), supersedes: superseded ?? null },
      undefined,
      tx,
    );
    return view(head, revision, true);
  }

  /** Admins may revise any agent; a proposer only their own version that is still open or was sent back. */
  private requireReviser(actor: Actor, head: Record<string, any>, latest: Record<string, any>) {
    if (actor.role === 'admin') return;
    requireValue(latest.proposedBy === actor.id, 'Only the proposer can revise this agent', 403);
    const status = head.versions[latest.version]?.status;
    requireValue(['proposed', 'rejected'].includes(status), 'Only a proposed or rejected agent can be revised', 409);
  }

  /** A still-open proposal is replaced by its revision so reviewers see one pending version. */
  private supersedePending(head: Record<string, any>, next: number) {
    const open = head.latestVersion;
    if (head.versions[open]?.status !== 'proposed') return undefined;
    head.versions[open] = { ...head.versions[open], status: 'superseded', supersededBy: next };
    return open as number;
  }

  private async decide(actor: Actor, agentId: string, body: z.infer<typeof decisionBody>, tx: Db) {
    const head = await this.head(agentId, actor, tx);
    const version = body.expectedVersion;
    const revision = await this.revision(agentId, version, actor, tx);
    const outcome = this.outcome(actor, head, revision, body.decision);
    head.versions[version] = {
      status: outcome.status,
      decidedBy: actor.id,
      decidedAt: new Date().toISOString(),
      decisionReason: body.reason,
    };
    if (outcome.superseded != null)
      head.versions[outcome.superseded] = {
        ...head.versions[outcome.superseded],
        status: 'superseded',
        supersededBy: version,
      };
    await this.c.store.put('agent', head, actor, tx);
    await this.c.store.event(
      actor,
      `agent.${outcome.status}`,
      { ...summary(revision), decisionReason: body.reason, supersedes: outcome.superseded ?? null },
      undefined,
      tx,
    );
    return view(head, revision, true);
  }

  private outcome(actor: Actor, head: Record<string, any>, revision: Record<string, any>, decision: string) {
    if (decision === 'retire') return this.retire(head, revision.version);
    if (decision === 'withdraw') return this.withdraw(actor, head, revision);
    return this.settle(actor, head, revision, decision);
  }

  private withdraw(actor: Actor, head: Record<string, any>, revision: Record<string, any>) {
    requireValue(revision.proposedBy === actor.id, 'Only the proposer can withdraw a proposal', 403);
    requireValue(head.versions[revision.version]?.status === 'proposed', 'Version is not awaiting a decision', 409);
    return { status: 'withdrawn' as const, superseded: undefined };
  }

  // OPEN QUESTION (owner decision pending): who may retire an approved agent. Today any decider can,
  // including its proposer. The route gate in routes() already requires decider authority for retire.
  private retire(head: Record<string, any>, version: number) {
    requireValue(head.approvedVersion === version, 'Only the currently approved version can be retired', 409);
    head.approvedVersion = null;
    return { status: 'retired' as const, superseded: undefined };
  }

  private settle(actor: Actor, head: Record<string, any>, revision: Record<string, any>, decision: string) {
    const version = revision.version;
    requireValue(head.versions[version]?.status === 'proposed', 'Version is not awaiting a decision', 409);
    requireValue(revision.proposedBy !== actor.id, 'The proposer cannot decide their own agent', 403);
    requireValue(
      head.approvedVersion == null || version > head.approvedVersion,
      'A newer version is already approved',
      409,
    );
    if (decision === 'reject') return { status: 'rejected' as const, superseded: undefined };
    const superseded = head.approvedVersion ?? undefined;
    head.approvedVersion = version;
    return { status: 'approved' as const, superseded };
  }

  private async head(agentId: string, scope: Scope, tx?: Db) {
    const head = await this.c.store.get('agent', agentId, scope, tx);
    requireValue(head, 'Agent not found', 404);
    return head;
  }

  private async revision(agentId: string, version: number, scope: Scope, tx?: Db) {
    const revision = await this.c.store.get('agent-revision', revisionId(agentId, version), scope, tx);
    requireValue(revision, 'Agent version not found', 404);
    return revision;
  }
}

const decider = (actor: Actor) => actor.role === 'admin' || actor.scopes.includes('gates:decide');

/** Trail payload: content digest instead of the full system prompt. */
function summary(revision: Record<string, any>) {
  const { instructions, ...rest } = revision;
  return rest;
}

/** Resolves the currently approved revision for run binding; retired or unapproved agents throw 403. */
export async function approvedAgent(c: Context, scope: Scope, agentId: string) {
  const head = await c.store.get('agent', agentId, scope);
  requireValue(head, 'Agent not found', 404);
  requireValue(head.approvedVersion != null, 'Agent is not approved or has been retired', 403);
  const revision = await c.store.get('agent-revision', revisionId(agentId, head.approvedVersion), scope);
  requireValue(revision, 'Approved agent revision is missing', 503);
  return revision;
}
