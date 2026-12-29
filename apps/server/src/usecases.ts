import { requireAdministrator } from './admin-areas.ts';
import { z } from 'zod';
import { Context } from './context.ts';
import { id as newId, requireValue, type RecordData, type Actor, type Scope, type Db as StoreDb } from './store.ts';
import { proofOf } from './fresh-auth.ts';
import { purposes } from '@pin/core';
import { mergeAnnex22 } from './annex22.ts';
import { ChangeControl } from './change-control.ts';
import { decisionBody, proposeBody, reviseBody, usecaseRevisionId } from './usecase-schemas.ts';

type Db = StoreDb;

export const defaultUsecaseId = 'synthetic-documents';
const legacyCreatedAt = '1970-01-01T00:00:00.000Z';
const revisionId = usecaseRevisionId;

/**
 * Use cases are a mutable head (version status ledger) plus one immutable
 * `usecase-revision` record per version. Approved content cannot be rewritten.
 */
export class Usecases {
  constructor(private c: Context) {}

  /** Seeds the default use case in one workspace. Reviewers must be that workspace's own users. */
  async seed(scope: Scope, reviewers = ['reviewer', 'admin'], decidedBy = 'admin', tx?: Db) {
    if (!tx) await this.migrateLegacy(scope);
    if (await this.c.store.get('usecase', defaultUsecaseId, scope, tx)) return;
    const revision = {
      id: revisionId(defaultUsecaseId, 1),
      usecaseId: defaultUsecaseId,
      version: 1,
      workspace: scope.workspace,
      name: 'Synthetic document completeness and drafts',
      classification: 'controlled-assistance',
      rationale: 'Presence checking and draft preparation only; excludes patient and critical quality decisions.',
      reviewers,
      reason: 'Bootstrap use case for synthetic demonstration',
      proposedBy: 'bootstrap',
      createdAt: new Date().toISOString(),
    };
    const state = {
      status: 'approved',
      decidedBy,
      decidedAt: revision.createdAt,
      decisionReason: 'Seeded at bootstrap',
    };
    await this.c.store.put('usecase-revision', revision, scope, tx);
    await this.c.store.put('usecase', this.newHead(revision, state), scope, tx);
  }

  routes() {
    const { app, auth, store } = this.c;
    app.get('/api/v1/usecases', async req => {
      const actor = await auth.actor(req, 'runs:read');
      return this.listViews(actor);
    });
    app.post('/api/v1/usecases', async req => {
      const actor = await this.adminSession(req);
      const body = proposeBody.parse(this.c.body(req));
      await auth.requireFreshAuth(actor, proofOf(body), purposes.usecasePropose());
      await this.requireEligibleReviewers(actor, body.reviewers);
      return store.exclusive(tx => this.propose(actor, body, tx));
    });
    app.post('/api/v1/usecases/:id/revisions', async req => {
      const actor = await this.adminSession(req);
      const body = reviseBody.parse(this.c.body(req));
      await auth.requireFreshAuth(actor, proofOf(body), purposes.usecaseRevise(this.c.params(req).id));
      if (body.reviewers) await this.requireEligibleReviewers(actor, body.reviewers);
      return store.exclusive(tx => this.revise(actor, this.c.params(req).id, body, tx));
    });
    app.post('/api/v1/usecases/:id/decision', async req => {
      const actor = await auth.actor(req);
      requireValue(actor.credentialKind === 'session', 'Human session required', 403);
      requireValue(actor.role === 'admin' || actor.scopes.includes('gates:decide'), 'Decision authority required', 403);
      const body = decisionBody.parse(this.c.body(req));
      await auth.requireFreshAuth(
        actor,
        proofOf(body),
        purposes.usecaseDecide(this.c.params(req).id, body.expectedVersion),
      );
      return store.exclusive(tx => this.decide(actor, this.c.params(req).id, body, tx));
    });
  }

  private async adminSession(req: Parameters<Context['body']>[0]) {
    const actor = await this.c.auth.actor(req);
    requireAdministrator(actor, 'quality');
    return actor;
  }

  private async propose(actor: Actor, body: z.infer<typeof proposeBody>, tx: Db) {
    const revision = this.makeRevision(actor, newId(), 1, body);
    const head = this.newHead(revision, { status: 'proposed' });
    await this.c.store.put('usecase-revision', revision, actor, tx);
    await this.c.store.put('usecase', head, actor, tx);
    await this.c.store.event(actor, 'usecase.proposed', revision, undefined, tx);
    return view(head, revision);
  }

  private async revise(actor: Actor, usecaseId: string, body: z.infer<typeof reviseBody>, tx: Db) {
    const head = await this.head(usecaseId, actor, tx);
    const latest = await this.revision(usecaseId, head.latestVersion, actor, tx);
    const { reason, password, proof, annex22, ...changes } = body;
    const version = head.latestVersion + 1;
    const revision = this.makeRevision(actor, usecaseId, version, {
      ...pickContent(latest),
      ...definedOnly(changes),
      annex22: mergeAnnex22(latest.annex22, annex22),
      reason,
    });
    head.latestVersion = version;
    head.versions[version] = { status: 'proposed' };
    await this.c.store.put('usecase-revision', revision, actor, tx);
    await this.c.store.put('usecase', head, actor, tx);
    await this.c.store.event(actor, 'usecase.revision-proposed', revision, undefined, tx);
    return view(head, revision);
  }

  private async decide(actor: Actor, usecaseId: string, body: z.infer<typeof decisionBody>, tx: Db) {
    const head = await this.head(usecaseId, actor, tx);
    const version = body.expectedVersion;
    requireValue(head.versions[version]?.status === 'proposed', 'Version is not awaiting a decision', 409);
    const revision = await this.revision(usecaseId, version, actor, tx);
    requireValue(revision.proposedBy !== actor.id, 'The proposer cannot decide their own use case', 403);
    requireValue(
      head.approvedVersion == null || version > head.approvedVersion,
      'A newer version is already approved',
      409,
    );
    const approved = body.decision === 'approve';
    requireValue(
      !approved || revision.classification !== 'controlled-assistance' || revision.retentionDays,
      'A controlled use case needs a retention period set before it can be approved',
      409,
    );
    if (approved) await new ChangeControl(this.c).requireUsecaseApproval(actor, revision, tx);
    head.versions[version] = {
      status: approved ? 'approved' : 'rejected',
      decidedBy: actor.id,
      decidedAt: new Date().toISOString(),
      decisionReason: body.reason,
    };
    const prior = approved ? head.approvedVersion : undefined;
    if (approved) head.approvedVersion = version;
    if (prior != null) head.versions[prior] = { ...head.versions[prior], status: 'superseded', supersededBy: version };
    // Older drafts can never be approved once a newer version is; close them so no one is asked to decide them.
    if (approved) supersedeDrafts(head, version);
    await this.c.store.put('usecase', head, actor, tx);
    await this.c.store.event(
      actor,
      approved ? 'usecase.approved' : 'usecase.rejected',
      { ...revision, decisionReason: body.reason, supersedes: prior ?? null },
      undefined,
      tx,
    );
    return view(head, revision);
  }

  async listViews(scope: Scope) {
    const heads = new Map((await this.c.store.list('usecase', scope)).map(head => [head.id, head]));
    const revisions = await this.c.store.list('usecase-revision', scope);
    return revisions.filter(rev => heads.has(rev.usecaseId)).map(rev => view(heads.get(rev.usecaseId)!, rev));
  }

  /** Resolves the currently approved version for run binding; throws 404/403 otherwise. */
  async approvedVersion(scope: Scope, usecaseId: string) {
    const head = await this.c.store.get('usecase', usecaseId, scope);
    requireValue(head, 'Use case not found', 404);
    requireValue(head.approvedVersion != null, 'Use case has no approved version', 403);
    const revision = await this.revision(usecaseId, head.approvedVersion, scope);
    return view(head, revision);
  }

  /** Reviewers must exist, be active, share the workspace and hold gates:decide. */
  async eligibleReviewers(scope: Scope, ids: string[], excludeId?: string) {
    const eligible: string[] = [];
    for (const id of new Set(ids)) {
      const user = await this.c.store.get('user', id, scope);
      const valid = user?.active && user.workspace === scope.workspace && user.scopes?.includes('gates:decide');
      if (valid && id !== excludeId) eligible.push(id);
    }
    return eligible;
  }

  private async requireEligibleReviewers(scope: Scope, ids: string[]) {
    const eligible = await this.eligibleReviewers(scope, ids);
    requireValue(
      eligible.length === new Set(ids).size,
      'Every reviewer must be an active workspace member with decision authority',
    );
  }

  private async head(usecaseId: string, scope: Scope, tx?: Db) {
    const head = await this.c.store.get('usecase', usecaseId, scope, tx);
    requireValue(head, 'Use case not found', 404);
    return head;
  }

  private async revision(usecaseId: string, version: number, scope: Scope, tx?: Db) {
    const revision = await this.c.store.get('usecase-revision', revisionId(usecaseId, version), scope, tx);
    requireValue(revision, 'Use case version not found', 404);
    return revision;
  }

  private makeRevision(actor: RecordData, usecaseId: string, version: number, content: RecordData) {
    return {
      id: revisionId(usecaseId, version),
      usecaseId,
      version,
      workspace: actor.workspace,
      ...pickContent(content),
      reason: content.reason,
      proposedBy: actor.id,
      createdAt: new Date().toISOString(),
    };
  }

  private newHead(revision: RecordData, state: RecordData) {
    return {
      id: revision.usecaseId,
      workspace: revision.workspace,
      latestVersion: revision.version,
      approvedVersion: state.status === 'approved' ? revision.version : null,
      versions: { [revision.version]: state },
    };
  }

  /** Early builds stored one mutable record per use case; convert it to head + revision. */
  private async migrateLegacy(scope: Scope) {
    for (const old of await this.c.store.list('usecase', scope)) {
      if (old.versions) continue;
      const revision = {
        ...pickContent(old),
        id: revisionId(old.id, old.version ?? 1),
        usecaseId: old.id,
        version: old.version ?? 1,
        workspace: old.workspace,
        reason: old.reason ?? 'Migrated approved use case',
        proposedBy: old.owner ?? old.approvedBy ?? 'unknown',
        // Deterministic so an interrupted migration re-runs to identical protected data.
        createdAt: old.createdAt ?? old.approvedAt ?? legacyCreatedAt,
      };
      const state = {
        status: old.status,
        decidedBy: old.approvedBy,
        decisionReason: 'Migrated from single-record use case',
      };
      await this.c.store.transaction(async tx => {
        // A revision left by an interrupted run is immutable; keep it and only finish the head.
        const kept = await this.c.store.get('usecase-revision', revision.id, scope, tx);
        if (!kept) await this.c.store.put('usecase-revision', revision, scope, tx);
        await this.c.store.put('usecase', this.newHead(kept ?? revision, state), scope, tx);
      });
    }
  }
}

function view(head: RecordData, revision: RecordData) {
  return { ...revision, id: head.id, revisionId: revision.id, ...head.versions[revision.version] };
}

function pickContent(source: RecordData) {
  const { name, classification, rationale, reviewers, retentionDays, annex22 } = source;
  return {
    name,
    classification,
    rationale,
    reviewers,
    ...(retentionDays && { retentionDays }),
    ...(annex22 && { annex22 }),
  };
}

function supersedeDrafts(head: RecordData, version: number) {
  for (const [key, state] of Object.entries(head.versions as Record<string, RecordData>))
    if (Number(key) < version && state.status === 'proposed')
      head.versions[key] = { ...state, status: 'superseded', supersededBy: version };
}

function definedOnly(values: RecordData) {
  return Object.fromEntries(Object.entries(values).filter(([, value]) => value !== undefined));
}

/** Binds a controlled run to an approved controlled use case and its eligible reviewers. */
export async function controlledBinding(c: Context, actor: Actor, usecaseId: string) {
  const usecases = new Usecases(c);
  const usecase = await usecases.approvedVersion(actor, usecaseId);
  requireValue(
    usecase.classification === 'controlled-assistance',
    'Use case is not classified for controlled assistance',
    403,
  );
  const reviewers = await usecases.eligibleReviewers(actor, usecase.reviewers, actor.id);
  requireValue(reviewers.length > 0, 'No eligible reviewer other than the requester is assigned to this use case', 409);
  return { usecase, reviewers };
}
