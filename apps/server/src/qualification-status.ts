import type { Context } from './context.ts';
import { requireValue, type Db, type RecordData, type Scope } from './store.ts';
import { annex22Gaps } from './annex22.ts';
import { ChangeControl } from './change-control.ts';
import { configDigest } from './qualification-config.ts';
import { headId, revisionId as modelRevisionId, toResolved } from './registry-model.ts';
import { usecaseRevisionId } from './usecase-schemas.ts';

/** Read models for the Qualification view, the Registry change-control notes and the qualification pack. */
export class QualificationStatus {
  private changes: ChangeControl;

  constructor(private c: Context) {
    this.changes = new ChangeControl(c);
  }

  async view(scope: Scope, usecaseId: string, tx?: Db) {
    const head = await this.c.store.get('usecase', usecaseId, scope, tx);
    requireValue(head, 'Use case not found', 404);
    const versions = await this.versions(scope, head, tx);
    const latest = versions.at(-1)!;
    const approved = versions.find(v => v.version === head.approvedVersion);
    const evaluations = (await this.c.store.list('evaluation', scope, tx)).filter(r => r.usecaseId === usecaseId);
    const results = evaluations.filter(r => r.evaluationType === 'qualification');
    const reviews = evaluations.filter(r => r.evaluationType === 'qualification-review');
    const waivers = evaluations.filter(r => r.evaluationType === 'qualification-waiver');
    const runs = (await this.c.store.list('qualification-run', scope, tx)).filter(r => r.usecaseId === usecaseId);
    const testsets = (await this.c.store.list('testset', scope, tx)).filter(set => set.usecaseId === usecaseId);
    const targets = [];
    for (const version of new Set([approved, latest]))
      if (version?.annex22?.configuration) targets.push(await this.target(scope, version, tx));
    return {
      usecase: { id: usecaseId, latestVersion: head.latestVersion, approvedVersion: head.approvedVersion ?? null },
      versions,
      gaps: latest.classification === 'controlled-assistance' ? annex22Gaps(latest.annex22) : [],
      legacy: Boolean(approved && !approved.annex22?.configuration),
      testsets,
      targets,
      results: results.sort((a, b) => a.createdAt.localeCompare(b.createdAt)),
      reviews: reviews.sort((a, b) => a.createdAt.localeCompare(b.createdAt)),
      waivers: waivers.sort((a, b) => a.createdAt.localeCompare(b.createdAt)),
      runs: runs.sort((a, b) => a.startedAt.localeCompare(b.startedAt)),
      openTriggers: approved?.annex22?.configuration ? await this.triggers(scope, approved, tx) : [],
    };
  }

  /** Proposed and current revisions of every route, with what each still awaits before approval or use. */
  async models(scope: Scope) {
    const rows = [];
    for (const head of await this.c.store.list('model', scope)) {
      const bound = (await this.changes.boundUsecases(scope, head.route)).map(u => u.name);
      for (const [key, state] of Object.entries(head.versions as Record<string, RecordData>)) {
        const version = Number(key);
        if (state.status !== 'proposed' && head.approvedVersion !== version) continue;
        const revision = await this.c.store.get('model-revision', modelRevisionId(head.route, version), scope);
        if (!revision) continue;
        const awaiting = await this.changes.awaitingForRevision(scope, toResolved(revision), undefined, [
          revision.proposedBy,
        ]);
        rows.push({ route: head.route, version, revisionId: revision.id, status: state.status, bound, awaiting });
      }
    }
    return rows;
  }

  private async versions(scope: Scope, head: RecordData, tx?: Db) {
    const versions = [];
    for (let version = 1; version <= head.latestVersion; version++) {
      const revision = await this.c.store.get('usecase-revision', usecaseRevisionId(head.id, version), scope, tx);
      if (revision) versions.push({ ...revision, ...head.versions[version] });
    }
    return versions;
  }

  /** Candidate revisions (current approved and proposed) of each bound route for one use-case version. */
  private async target(scope: Scope, usecase: RecordData, tx?: Db) {
    const { routes, mode, preset } = usecase.annex22.configuration;
    const candidates = [];
    for (const route of routes as string[]) {
      const head = await this.c.store.get('model', headId(route), scope, tx);
      for (const [key, state] of Object.entries((head?.versions ?? {}) as Record<string, RecordData>)) {
        const version = Number(key);
        if (state.status !== 'proposed' && head!.approvedVersion !== version) continue;
        const revision = await this.c.store.get('model-revision', modelRevisionId(route, version), scope, tx);
        if (!revision) continue;
        const resolved = toResolved(revision);
        // A proposed revision's own proposer cannot be the second person for its results.
        const excluded = state.status === 'proposed' ? [revision.proposedBy] : [];
        const awaiting = await this.changes.awaiting(scope, usecase, resolved, tx, excluded);
        candidates.push({
          route,
          version,
          revisionId: revision.id,
          status: state.status,
          configDigest: configDigest(resolved, mode, preset, this.c.config.runtimeEngine),
          awaiting: awaiting.map(({ testsetId, missing }) => ({ testsetId, missing })),
        });
      }
    }
    return { usecaseVersion: usecase.version, testsetIds: usecase.annex22.testData?.testsetIds ?? [], candidates };
  }

  /** Reassessment triggers of the approved version. Drift and edit-rate signals are not detected automatically. */
  private async triggers(scope: Scope, approved: RecordData, tx?: Db) {
    const { reassessment } = approved.annex22;
    const triggers = [];
    if (reassessment?.intervalMonths && approved.decidedAt) {
      const due = new Date(approved.decidedAt);
      due.setUTCMonth(due.getUTCMonth() + reassessment.intervalMonths);
      const open = due.getTime() <= Date.now();
      triggers.push({
        trigger: 'periodic',
        status: open ? 'open' : 'scheduled',
        detail: `Periodic review due ${due.toISOString().slice(0, 10)}`,
      });
    }
    const target = await this.target(scope, approved, tx);
    for (const candidate of target.candidates) {
      const qualified = !candidate.awaiting.length;
      if (candidate.status === 'proposed')
        triggers.push({
          trigger: 'model-change',
          status: 'open',
          detail: `${candidate.route} v${candidate.version} proposed; ${qualified ? 'reviewed results pass' : 'awaiting reviewed test results'}`,
        });
      else if (!qualified)
        triggers.push({
          trigger: 'config-change',
          status: 'open',
          detail: `${candidate.route} v${candidate.version} in use lacks passing results for the current configuration; controlled runs are blocked`,
        });
    }
    for (const kind of ['drift-signal', 'near-zero-edit-rate'])
      if (reassessment?.triggers?.includes(kind))
        triggers.push({
          trigger: kind,
          status: 'manual',
          detail: 'Not detected automatically; review it under the monitoring plan',
        });
    return triggers;
  }
}
