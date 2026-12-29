import { requireAdministrator } from './admin-areas.ts';
import { z } from 'zod';
import type { FastifyRequest } from 'fastify';
import type { Context } from './context.ts';
import { requireValue, type RecordData, type Scope, type Db, type Actor } from './store.ts';
import {
  contentSchema,
  headId,
  normalizeContent,
  revisionId,
  withLegacyLimits,
  type ModelContent,
} from './registry-model.ts';
import { proofFields, proofOf } from './fresh-auth.ts';
import { purposes } from '@pin/core';
import { ChangeControl } from './change-control.ts';

const approval = { reason: z.string().min(3).max(2000), ...proofFields };
const proposeBody = contentSchema.extend(approval);
const reviseBody = contentSchema.omit({ route: true }).partial().extend(approval).strict();
const decisionBody = z
  .object({
    decision: z.enum(['approve', 'reject', 'revoke']),
    expectedVersion: z.number().int().min(1),
    ...approval,
  })
  .strict();

/**
 * Model routes are a mutable head plus one immutable `model-revision` record per
 * version. Dispatch only ever reads the approved revision.
 */
export class ModelRegistry {
  constructor(private c: Context) {}

  routes() {
    const { app, auth, store } = this.c;
    app.get('/api/v1/models/registry', async req => {
      const actor = await auth.actor(req);
      return this.listViews(actor);
    });
    app.post('/api/v1/models', async req => {
      const actor = await this.adminSession(req);
      const { reason, password, proof, ...content } = proposeBody.parse(this.c.body(req));
      await auth.requireFreshAuth(actor, proofOf({ password, proof }), purposes.modelPropose());
      const normalized = normalizeContent(content);
      await this.c.network.check(normalized.endpoint, normalized.location);
      return store.exclusive(tx => this.propose(actor, normalized, reason, tx));
    });
    app.post('/api/v1/models/:route/revisions', async req => {
      const actor = await this.adminSession(req);
      const { reason, password, proof, ...changes } = reviseBody.parse(this.c.body(req));
      await auth.requireFreshAuth(actor, proofOf({ password, proof }), purposes.modelRevise(this.c.params(req).route));
      // Resolved outside the ledger lock; the revision is normalised again inside it.
      const preview = await this.revised(actor, this.c.params(req).route, changes);
      await this.c.network.check(preview.endpoint, preview.location);
      return store.exclusive(tx => this.revise(actor, this.c.params(req).route, changes, reason, tx));
    });
    app.post('/api/v1/models/:route/decision', async req => {
      const actor = await auth.actor(req);
      requireValue(actor.credentialKind === 'session', 'Human session required', 403);
      requireValue(actor.role === 'admin' || actor.scopes.includes('gates:decide'), 'Decision authority required', 403);
      const body = decisionBody.parse(this.c.body(req));
      await auth.requireFreshAuth(
        actor,
        proofOf(body),
        purposes.modelDecide(this.c.params(req).route, body.expectedVersion),
      );
      return store.exclusive(tx => this.decide(actor, this.c.params(req).route, body, tx));
    });
  }

  async listViews(scope: Scope) {
    const heads = new Map((await this.c.store.list('model', scope)).map(head => [head.route, head]));
    const revisions = await this.c.store.list('model-revision', scope);
    return revisions
      .filter(revision => heads.has(revision.route))
      .sort((a, b) => a.route.localeCompare(b.route) || a.version - b.version)
      .map(revision => view(heads.get(revision.route)!, revision));
  }

  private async adminSession(req: FastifyRequest) {
    const actor = await this.c.auth.actor(req);
    requireAdministrator(actor, 'models');
    return actor;
  }

  private async propose(actor: Actor, content: ModelContent, reason: string, tx: Db) {
    const existing = await this.c.store.get('model', headId(content.route), actor, tx);
    requireValue(!existing, 'Route already exists; propose a revision instead', 409);
    const revision = makeRevision(actor, content, 1, reason);
    const head = newHead(revision, { status: 'proposed' });
    await this.c.store.put('model-revision', revision, actor, tx);
    await this.c.store.put('model', head, actor, tx);
    await this.c.store.event(actor, 'model.proposed', revision, undefined, tx);
    return view(head, revision);
  }

  /** The content a revision with `changes` would have, from the latest revision. */
  private async revised(actor: Actor, route: string, changes: RecordData, tx?: Db) {
    const head = await this.head(route, actor, tx);
    const latest = await this.revision(route, head.latestVersion, actor, tx);
    const defined = Object.fromEntries(Object.entries(changes).filter(([, value]) => value !== undefined));
    return normalizeContent({ ...pickContent(latest), ...defined });
  }

  private async revise(actor: Actor, route: string, changes: RecordData, reason: string, tx: Db) {
    const head = await this.head(route, actor, tx);
    const content = await this.revised(actor, route, changes, tx);
    const version = head.latestVersion + 1;
    const revision = makeRevision(actor, content, version, reason);
    head.latestVersion = version;
    head.versions[version] = { status: 'proposed' };
    await this.c.store.put('model-revision', revision, actor, tx);
    await this.c.store.put('model', head, actor, tx);
    await this.c.store.event(actor, 'model.revision-proposed', revision, undefined, tx);
    return view(head, revision);
  }

  private async decide(actor: Actor, route: string, body: z.infer<typeof decisionBody>, tx: Db) {
    const head = await this.head(route, actor, tx);
    const version = body.expectedVersion;
    const revision = await this.revision(route, version, actor, tx);
    const outcome =
      body.decision === 'revoke' ? this.revoke(head, version) : this.settle(actor, head, revision, body.decision);
    if (outcome.status === 'approved') await new ChangeControl(this.c).requireModelApproval(actor, revision, tx);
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
    await this.c.store.put('model', head, actor, tx);
    await this.c.store.event(
      actor,
      `model.${outcome.status}`,
      { ...revision, decisionReason: body.reason, supersedes: outcome.superseded ?? null },
      undefined,
      tx,
    );
    return view(head, revision);
  }

  private revoke(head: RecordData, version: number) {
    requireValue(head.approvedVersion === version, 'Only the currently approved version can be revoked', 409);
    head.approvedVersion = null;
    return { status: 'revoked' as const, superseded: undefined };
  }

  private settle(actor: RecordData, head: RecordData, revision: RecordData, decision: 'approve' | 'reject') {
    const version = revision.version;
    requireValue(head.versions[version]?.status === 'proposed', 'Version is not awaiting a decision', 409);
    requireValue(revision.proposedBy !== actor.id, 'The proposer cannot decide their own model route', 403);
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

  private async head(route: string, scope: Scope, tx?: Db) {
    const head = await this.c.store.get('model', headId(route), scope, tx);
    requireValue(head, 'Model route not found', 404);
    return head;
  }

  private async revision(route: string, version: number, scope: Scope, tx?: Db) {
    const revision = await this.c.store.get('model-revision', revisionId(route, version), scope, tx);
    requireValue(revision, 'Model route version not found', 404);
    return revision;
  }
}

export function makeRevision(
  actor: RecordData,
  content: ModelContent,
  version: number,
  reason: string,
  extra: RecordData = {},
) {
  return {
    id: revisionId(content.route, version),
    version,
    workspace: actor.workspace,
    ...content,
    reason,
    proposedBy: actor.id,
    createdAt: new Date().toISOString(),
    ...extra,
  };
}

export function newHead(revision: RecordData, state: RecordData) {
  return {
    id: headId(revision.route),
    route: revision.route,
    workspace: revision.workspace,
    latestVersion: revision.version,
    approvedVersion: state.status === 'approved' ? revision.version : null,
    versions: { [revision.version]: state },
  };
}

function view(head: RecordData, revision: RecordData) {
  const { id, ...content } = revision;
  return {
    ...content,
    ...withLegacyLimits(content),
    revisionId: id,
    ...head.versions[revision.version],
    current: head.approvedVersion === revision.version,
  };
}

function pickContent(revision: RecordData) {
  const { id, version, workspace, reason, proposedBy, createdAt, bootstrap, ...content } = revision;
  return content;
}
