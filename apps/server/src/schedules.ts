import { z } from 'zod';
import { proofOf } from './fresh-auth.ts';
import { purposes } from '@pin/core';
import type { FastifyRequest } from 'fastify';
import type { Context } from './context.ts';
import { id as newId, requireValue, type Actor, type Db, type RecordData, type Scope } from './store.ts';
import { revisionId as agentRevisionId } from './agent-model.ts';
import { controlledBinding, defaultUsecaseId } from './usecases.ts';
import {
  decisionBody,
  makeRevision,
  normalizeContent,
  pickContent,
  proposeBody,
  reviseBody,
  revisionId,
  timetableOf,
  view,
  type ScheduleContent,
} from './schedule-model.ts';
import { scheduleSettings } from './schedule-settings.ts';
import { scheduleEvent } from './schedule-events.ts';
import { grantDelegation, revokeDelegation } from './schedule-delegation.ts';
import { checkConditions } from './schedule-conditions.ts';
import { nextFire } from '@pin/core/schedule-time';

const decider = (actor: Actor) => actor.role === 'admin' || actor.scopes.includes('gates:decide');
const minute = (ms: number) => ms - (ms % 60000);

/**
 * Schedules follow the agent pattern: a mutable head plus one immutable `schedule-revision` per version.
 * Propose, then a different person approves. Approval also grants the owner's scoped, expiring delegation.
 */
export class Schedules {
  constructor(private c: Context) {}

  routes() {
    const { app, auth, store } = this.c;
    app.get('/api/v1/schedules', async req => this.listViews(await auth.actor(req, 'runs:read')));
    app.post('/api/v1/schedules', async req => {
      const actor = await this.ownerSession(req);
      const { reason, password, proof, ...content } = proposeBody.parse(this.c.body(req));
      await auth.requireFreshAuth(actor, proofOf({ password, proof }), purposes.schedulePropose());
      return store.exclusive(tx => this.propose(actor, content, reason, tx));
    });
    app.post('/api/v1/schedules/:id/revisions', async req => {
      const actor = await this.ownerSession(req);
      const { reason, password, proof, ...changes } = reviseBody.parse(this.c.body(req));
      const scheduleId = this.c.params(req).id;
      await auth.requireFreshAuth(actor, proofOf({ password, proof }), purposes.scheduleRevise(scheduleId));
      return store.exclusive(tx => this.revise(actor, this.c.params(req).id, changes, reason, tx));
    });
    app.post('/api/v1/schedules/:id/decision', async req => {
      const actor = await auth.actor(req, 'runs:read');
      requireValue(actor.credentialKind === 'session', 'Human session required', 403);
      const body = decisionBody.parse(this.c.body(req));
      await auth.requireFreshAuth(
        actor,
        proofOf(body),
        purposes.scheduleDecide(this.c.params(req).id, body.expectedVersion),
      );
      return store.exclusive(tx => this.decide(actor, this.c.params(req).id, body, tx));
    });
    app.get('/api/v1/schedules/:id/firings', async req => {
      const actor = await auth.actor(req, 'runs:read');
      const head = await this.head(this.c.params(req).id, actor);
      requireValue(decider(actor) || head.ownerId === actor.id, 'Schedule not found', 404);
      return (await store.list('schedule-firing', actor))
        .filter(firing => firing.scheduleId === head.id)
        .sort((a, b) => b.fireTime.localeCompare(a.fireTime))
        .slice(0, 50);
    });
  }

  /** Reviewers and admins see every schedule; everyone else their own, including proposals they made. */
  async listViews(actor: Actor) {
    const all = decider(actor);
    const heads = new Map((await this.c.store.list('schedule', actor)).map(head => [head.id, head]));
    const revisions = (await this.c.store.list('schedule-revision', actor)).filter(
      rev =>
        heads.has(rev.scheduleId) &&
        (all || rev.proposedBy === actor.id || heads.get(rev.scheduleId)!.ownerId === actor.id),
    );
    const agents = new Map((await this.c.store.list('agent', actor)).map(agent => [agent.id, agent]));
    return revisions
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .map(rev => {
        const approved = agents.get(rev.agentId)?.approvedVersion ?? null;
        return view(heads.get(rev.scheduleId)!, rev, {
          agentApprovedVersion: approved,
          updateAvailable: approved !== null && approved > rev.agentVersion,
        });
      });
  }

  /** Any human session that may start runs. API keys and delegations never own schedules. */
  private async ownerSession(req: FastifyRequest) {
    const actor = await this.c.auth.actor(req, 'runs:write');
    requireValue(actor.credentialKind === 'session', 'Human session required', 403);
    return actor;
  }

  private async propose(actor: Actor, raw: ScheduleContent, reason: string, tx: Db) {
    const { content, agentName } = await this.validate(actor, raw, tx);
    const revision = makeRevision(actor, newId(), 1, content, reason, agentName);
    const head = {
      id: revision.scheduleId,
      workspace: actor.workspace,
      ownerId: actor.id,
      agentId: content.agentId,
      status: 'proposed',
      latestVersion: 1,
      approvedVersion: null,
      versions: { 1: { status: 'proposed' } },
      consecutiveFailures: 0,
    };
    await this.c.store.put('schedule-revision', revision, actor, tx);
    await this.c.store.put('schedule', head, actor, tx);
    await scheduleEvent(this.c, actor, 'schedule.proposed', head, revision, { reason }, tx);
    return view(head, revision);
  }

  private async revise(actor: Actor, scheduleId: string, changes: Partial<ScheduleContent>, reason: string, tx: Db) {
    const head = await this.head(scheduleId, actor, tx);
    const latest = await this.revision(scheduleId, head.latestVersion, actor, tx);
    this.requireReviser(actor, head);
    requireValue(
      !changes.agentId || changes.agentId === head.agentId,
      'A schedule keeps its agent; propose a new schedule',
    );
    const defined = Object.fromEntries(Object.entries(changes).filter(([, value]) => value !== undefined));
    const { content, agentName } = await this.validate(
      actor,
      { ...pickContent(latest), ...defined } as ScheduleContent,
      tx,
    );
    const version = head.latestVersion + 1;
    const revision = makeRevision(actor, scheduleId, version, content, reason, agentName);
    const open = head.versions[head.latestVersion]?.status === 'proposed' ? head.latestVersion : undefined;
    if (open) head.versions[open] = { ...head.versions[open], status: 'superseded', supersededBy: version };
    head.latestVersion = version;
    head.versions[version] = { status: 'proposed' };
    await this.c.store.put('schedule-revision', revision, actor, tx);
    await this.c.store.put('schedule', head, actor, tx);
    await scheduleEvent(this.c, actor, 'schedule.proposed', head, revision, { reason, supersedes: open ?? null }, tx);
    return view(head, revision);
  }

  /** The owner revises. After the owner left, a new owner proposes; admins get no silent reassignment. */
  private requireReviser(actor: Actor, head: RecordData) {
    const ownerGone = head.status === 'paused' && head.pauseReason === 'owner-left';
    requireValue(head.ownerId === actor.id || ownerGone, 'Only the schedule owner can revise it', 403);
  }

  /** Validates timetable, workspace limits, pinned agent version, policy tools and, for documents agents, the use case. */
  private async validate(actor: Actor, raw: ScheduleContent, tx: Db) {
    const settings = await scheduleSettings(this.c, actor, tx);
    const content = normalizeContent(raw, settings, Date.now());
    const agent = await this.c.store.get('agent', content.agentId, actor, tx);
    requireValue(agent, 'Agent not found', 404);
    requireValue(
      agent.approvedVersion === content.agentVersion,
      'Schedules pin the currently approved agent version',
      409,
    );
    const agentRevision = (await this.c.store.get(
      'agent-revision',
      agentRevisionId(agent.id, content.agentVersion),
      actor,
      tx,
    ))!;
    const policy = await this.c.auth.policy(actor, tx);
    const missing = agentRevision.tools.filter((tool: string) => !policy.tools.includes(tool));
    requireValue(!missing.length, `Tools not permitted by workspace policy: ${missing.join(', ')}`, 403);
    if (agentRevision.mode === 'documents') await controlledBinding(this.c, actor, defaultUsecaseId);
    return { content, agentName: agentRevision.name as string };
  }

  private async decide(actor: Actor, scheduleId: string, body: z.infer<typeof decisionBody>, tx: Db) {
    const head = await this.head(scheduleId, actor, tx);
    const revision = await this.revision(scheduleId, body.expectedVersion, actor, tx);
    const owner = head.ownerId === actor.id;
    const state = head.versions[revision.version]?.status;
    const stamp = { decidedBy: actor.id, decidedAt: new Date().toISOString(), decisionReason: body.reason };
    if (body.decision === 'approve' || body.decision === 'reject') {
      requireValue(decider(actor), 'Decision authority required', 403);
      requireValue(state === 'proposed', 'Version is not awaiting a decision', 409);
      requireValue(revision.proposedBy !== actor.id, 'The proposer cannot decide their own schedule', 403);
      if (body.decision === 'reject') return this.reject(actor, head, revision, stamp, tx);
      return this.approve(actor, head, revision, stamp, tx);
    }
    requireValue(
      revision.version === (head.approvedVersion ?? revision.version),
      'Decide on the approved version',
      409,
    );
    if (body.decision === 'resume') return this.resume(actor, head, revision, owner, tx);
    requireValue(owner || decider(actor), 'Only the owner or a reviewer can do that', 403);
    if (body.decision === 'retire') return this.retire(actor, head, revision, stamp, tx);
    return this.pause(actor, head, revision, tx);
  }

  private async reject(actor: Actor, head: RecordData, revision: RecordData, stamp: RecordData, tx: Db) {
    head.versions[revision.version] = { status: 'rejected', ...stamp };
    if (head.approvedVersion == null) head.status = 'rejected';
    await this.c.store.put('schedule', head, actor, tx);
    await scheduleEvent(
      this.c,
      actor,
      'schedule.rejected',
      head,
      revision,
      { decisionReason: stamp.decisionReason },
      tx,
    );
    return view(head, revision);
  }

  private async approve(actor: Actor, head: RecordData, revision: RecordData, stamp: RecordData, tx: Db) {
    const settings = await scheduleSettings(this.c, actor, tx);
    const agent = await this.c.store.get('agent', head.agentId, actor, tx);
    requireValue(
      agent?.approvedVersion === revision.agentVersion,
      'The pinned agent version is no longer approved',
      409,
    );
    if (settings.requireIndependentApprovers) {
      const agentApprover = agent!.versions[revision.agentVersion]?.decidedBy;
      requireValue(
        actor.id !== agentApprover,
        'This workspace needs an approver independent of the agent approver',
        403,
      );
    }
    const now = Date.now();
    if (head.approvedVersion != null)
      head.versions[head.approvedVersion] = {
        ...head.versions[head.approvedVersion],
        status: 'superseded',
        supersededBy: revision.version,
      };
    head.versions[revision.version] = { status: 'approved', ...stamp };
    Object.assign(head, {
      status: 'active',
      approvedVersion: revision.version,
      ownerId: revision.proposedBy,
      pauseReason: null,
      consecutiveFailures: 0,
      anchor: minute(now),
    });
    const delegation = await grantDelegation(this.c, actor, head, revision, tx);
    head.delegationExpiresAt = delegation.expiresAt;
    head.nextFireAt = nextFire(timetableOf(revision, head.anchor), now);
    await this.c.store.put('schedule', head, actor, tx);
    await scheduleEvent(
      this.c,
      actor,
      'schedule.approved',
      head,
      revision,
      {
        decisionReason: stamp.decisionReason,
        nextFireAt: head.nextFireAt,
        delegationExpiresAt: head.delegationExpiresAt,
      },
      tx,
    );
    return view(head, revision);
  }

  private async retire(actor: Actor, head: RecordData, revision: RecordData, stamp: RecordData, tx: Db) {
    requireValue(
      head.status !== 'retired' && head.approvedVersion != null,
      'Only an approved schedule can be retired',
      409,
    );
    head.versions[revision.version] = { status: 'retired', ...stamp };
    Object.assign(head, { status: 'retired', approvedVersion: null, pauseReason: null });
    await revokeDelegation(this.c, actor, head.id, tx);
    await this.c.store.put('schedule', head, actor, tx);
    await scheduleEvent(
      this.c,
      actor,
      'schedule.retired',
      head,
      revision,
      { decisionReason: stamp.decisionReason },
      tx,
    );
    return view(head, revision);
  }

  private async pause(actor: Actor, head: RecordData, revision: RecordData, tx: Db) {
    requireValue(head.status === 'active', 'Only an active schedule can be paused', 409);
    Object.assign(head, { status: 'paused', pauseReason: 'manual' });
    await this.c.store.put('schedule', head, actor, tx);
    await scheduleEvent(this.c, actor, 'schedule.paused', head, revision, { reason: 'manual' }, tx);
    return view(head, revision);
  }

  /** Resume re-checks every firing condition and recomputes the next slot from now; it never backfills. */
  private async resume(actor: Actor, head: RecordData, revision: RecordData, owner: boolean, tx: Db) {
    requireValue(owner || actor.role === 'admin', 'Only the owner or an admin can resume a schedule', 403);
    requireValue(head.status === 'paused', 'Only a paused schedule can be resumed', 409);
    const blocked = await checkConditions(this.c, actor, head, revision, Date.now());
    requireValue(
      !('reason' in blocked),
      `Cannot resume yet (${(blocked as any).reason}); revise the schedule instead`,
      409,
    );
    Object.assign(head, { status: 'active', pauseReason: null, consecutiveFailures: 0 });
    head.nextFireAt = nextFire(timetableOf(revision, head.anchor), Date.now());
    await this.c.store.put('schedule', head, actor, tx);
    await scheduleEvent(this.c, actor, 'schedule.resumed', head, revision, { nextFireAt: head.nextFireAt }, tx);
    return view(head, revision);
  }

  private async head(scheduleId: string, scope: Scope, tx?: Db) {
    const head = await this.c.store.get('schedule', scheduleId, scope, tx);
    requireValue(head, 'Schedule not found', 404);
    return head;
  }

  private async revision(scheduleId: string, version: number, scope: Scope, tx?: Db) {
    const revision = await this.c.store.get('schedule-revision', revisionId(scheduleId, version), scope, tx);
    requireValue(revision, 'Schedule version not found', 404);
    return revision;
  }
}
