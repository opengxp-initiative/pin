import { scheduleActive } from './run-queries.ts';
import { logWorkerError } from './logging.ts';
import type { Context } from './context.ts';
import { isActiveRun } from '@pin/core';
import type { RunLifecycle } from './run-lifecycle.ts';
import type { Actor } from './store.ts';
import { RunCreation } from './run-create.ts';
import { binding } from './agent-runs.ts';
import { decideRoute } from './model-routing.ts';
import type { Db, RecordData, Scope } from './store.ts';
import { pauseHints, revisionId, timetableOf } from './schedule-model.ts';
import { scheduleSettings } from './schedule-settings.ts';
import { scheduleEvent } from './schedule-events.ts';
import { checkConditions } from './schedule-conditions.ts';
import { insertFiring, newFiring, planSlots } from './schedule-firings.ts';
import { revokeDelegation } from './schedule-delegation.ts';
import { lockStranded, strandedRecords } from './instance-lease.ts';

const TICK_MS = 30_000;
const service = (workspace: string) => ({ id: 'service', workspace });

type Claim = { slot: number; key: string; catchUp: boolean };

/**
 * Fires approved schedules. `nextFireAt` lives on the persisted head; a slot is claimed under the Postgres advisory
 * lock plus the unique firing record `scheduleId:fireTime`, so replicas and restarts never double fire.
 * Unattended firings only create ordinary runs as the owner; they never decide a gate or execute a command.
 */
export class ScheduleWorker {
  constructor(
    private c: Context,
    private runs: RunLifecycle,
    private now: () => number = Date.now,
  ) {}

  start() {
    this.c.workers.every('schedule-worker', TICK_MS, () => this.tick());
  }

  /**
   * A claim whose run never got created (its instance stopped between claim and launch) is closed as interrupted,
   * never retried. Only claims of instances whose lease ran out: a live replica may be launching right now.
   */
  async recover(unheld = true) {
    const store = this.c.store;
    for (const row of await strandedRecords(store, 'schedule-firing', `data->>'outcome' = 'claimed'`, unheld))
      await store.transaction(async tx => {
        const firing = await lockStranded(store, tx, 'schedule-firing', row, ['claimed']);
        if (firing) await store.put('schedule-firing', { ...firing, outcome: 'interrupted', settled: true }, row, tx);
      });
  }

  async tick() {
    for (const head of await this.c.store.listAcrossWorkspaces('schedule')) {
      if (head.status !== 'active') continue;
      await this.visit(head).catch(e => logWorkerError(this.c.app.log, 'schedule-visit', e));
    }
    await this.settleFirings();
  }

  private async visit(head: RecordData) {
    const scope = await this.c.store.requireScope(head.workspace);
    const revision = await this.c.store.get('schedule-revision', revisionId(head.id, head.approvedVersion), scope);
    if (!revision) return;
    const check = await checkConditions(this.c, scope, head, revision, this.now());
    if ('reason' in check) return this.pause(scope, head.id, check.reason);
    if (head.nextFireAt > this.now()) return;
    const claim = await this.claim(scope, head, revision);
    if (claim) await this.launch(scope, head.id, revision, check, claim);
  }

  /** Pauses an active schedule and records why. */
  async pause(scope: Scope, scheduleId: string, reason: string) {
    await this.c.store.exclusive(tx => pauseSchedule(this.c, scope, scheduleId, reason, tx));
  }

  /** Decides this tick's slot under the lock and persists the next one. Returns nothing if another worker got there first. */
  private async claim(scope: Scope, head: RecordData, revision: RecordData): Promise<Claim | undefined> {
    return this.c.store.exclusive(async tx => {
      const fresh = await this.c.store.get('schedule', head.id, scope, tx);
      if (fresh?.status !== 'active' || fresh.nextFireAt !== head.nextFireAt) return undefined;
      const table = timetableOf(revision, fresh.anchor);
      const plan = planSlots(table, fresh.nextFireAt, this.now(), revision.catchUp, revision.startingDeadlineMinutes);
      const actor = service(fresh.workspace);
      for (const slot of plan.missed)
        if (
          await insertFiring(
            tx,
            scope,
            newFiring(fresh, revision.version, slot, 'missed', { reason: 'not started in time' }),
            this.c.store.validation,
          )
        )
          await scheduleEvent(
            this.c,
            actor,
            'schedule.missed',
            fresh,
            revision,
            { scheduledFor: new Date(slot).toISOString() },
            tx,
          );
      fresh.nextFireAt = plan.next;
      if (plan.fire === undefined) return void (await this.c.store.put('schedule', fresh, scope, tx));
      const claimed = newFiring(fresh, revision.version, plan.fire, 'claimed', {
        catchUp: plan.catchUp,
        claimedAt: this.now(),
        heldBy: this.c.instance.id,
      });
      if (!(await insertFiring(tx, scope, claimed, this.c.store.validation))) return undefined;
      Object.assign(fresh, { lastFireKey: claimed.id, lastFireAt: claimed.fireTime });
      await this.c.store.put('schedule', fresh, scope, tx);
      return { slot: plan.fire, key: claimed.id, catchUp: plan.catchUp };
    });
  }

  private async launch(scope: Scope, scheduleId: string, revision: RecordData, check: RecordData, claim: Claim) {
    const { actor, agent } = check;
    const head = (await this.c.store.get('schedule', scheduleId, scope))!;
    try {
      const skip = await this.refusal(scope, scheduleId, revision, agent, actor);
      if (skip) return await this.skip(scope, head, revision, claim, skip);
      const run = await this.createRun(revision, agent, actor, claim);
      await this.markFired(scope, head, revision, claim, run.id);
      this.runs.start(run, actor, 'scheduled-run');
    } catch (error: any) {
      await this.fail(scope, head, revision, claim, String(error.message ?? 'Run could not start'));
    }
  }

  /** Single flight, then budget admission. Returns the reason to skip this firing, if any. */
  private async refusal(scope: Scope, scheduleId: string, revision: RecordData, agent: RecordData, actor: RecordData) {
    if (await scheduleActive(this.c.store, scope, scheduleId)) return 'previous run still active';
    const policy = await this.c.auth.policy(scope);
    const routing = await decideRoute(
      this.c.store,
      scope,
      policy,
      agent.mode,
      agent.model ?? undefined,
      this.c.config.testProvider,
    );
    const route = await this.c.auth.route(routing.route, scope);
    if (route.location !== 'hosted') return undefined;
    if (!(revision.capUsdPerFiring > 0)) return 'budget not available for this firing';
    // Hosted firings draw on the owner's layers (personal, team, workspace) like interactive use,
    // and the per-firing cap must still fit what the global ceiling allows.
    try {
      await this.c.budget.precheck(actor as Actor, route.credentialRef);
    } catch {
      return "owner's AI budget is used up";
    }
    const { availableUsd } = await this.c.budget.status(scope);
    return revision.capUsdPerFiring <= availableUsd ? undefined : 'budget not available for this firing';
  }

  private async createRun(revision: RecordData, agent: RecordData, actor: RecordData, claim: Claim) {
    const input = {
      input: revision.input,
      mode: agent.mode,
      preset: 'agent',
      ...(agent.model && { model: agent.model }),
    };
    const run = await new RunCreation(this.c).create(actor as any, input, binding(agent));
    Object.assign(run, {
      schedule: {
        id: revision.scheduleId,
        version: revision.version,
        fireKey: claim.key,
        catchUp: claim.catchUp,
        capUsdPerFiring: revision.capUsdPerFiring,
      },
    });
    await this.c.store.put('run', run, actor as any);
    return run;
  }

  private async markFired(scope: Scope, head: RecordData, revision: RecordData, claim: Claim, runId: string) {
    await this.updateFiring(scope, claim.key, { outcome: 'run', runId });
    await scheduleEvent(
      this.c,
      service(head.workspace),
      'schedule.fired',
      head,
      revision,
      { fireKey: claim.key, catchUp: claim.catchUp },
      undefined,
      runId,
    );
  }

  private async skip(scope: Scope, head: RecordData, revision: RecordData, claim: Claim, reason: string) {
    await this.updateFiring(scope, claim.key, { outcome: 'skipped', reason, settled: true });
    await scheduleEvent(this.c, service(head.workspace), 'schedule.skipped', head, revision, {
      fireKey: claim.key,
      reason,
    });
  }

  private async fail(scope: Scope, head: RecordData, revision: RecordData, claim: Claim, reason: string) {
    await this.updateFiring(scope, claim.key, { outcome: 'failed', reason: reason.slice(0, 300) });
    await this.count(scope, head.id, revision, false);
  }

  private async updateFiring(scope: Scope, key: string, changes: RecordData) {
    await this.c.store.exclusive(async tx => {
      const firing = await this.c.store.get('schedule-firing', key, scope, tx);
      if (firing) await this.c.store.put('schedule-firing', { ...firing, ...changes }, scope, tx);
    });
  }

  /** Counts finished runs toward consecutive failures; the Nth failure in a row pauses the schedule. */
  private async settleFirings() {
    for (const firing of await this.c.store.listAcrossWorkspaces('schedule-firing')) {
      if (firing.outcome !== 'run' || firing.settled) continue;
      const scope = await this.c.store.requireScope(firing.workspace);
      const run = await this.c.store.get('run', firing.runId, scope);
      if (!run || isActiveRun(run)) continue;
      const revision = await this.c.store.get(
        'schedule-revision',
        revisionId(firing.scheduleId, firing.version),
        scope,
      );
      await this.updateFiring(scope, firing.id, { settled: true, runStatus: run.status });
      if (revision) await this.count(scope, firing.scheduleId, revision, run.status === 'completed');
    }
  }

  private async count(scope: Scope, scheduleId: string, revision: RecordData, ok: boolean) {
    const limit = (await scheduleSettings(this.c, scope)).maxConsecutiveFailures;
    const tripped = await this.c.store.exclusive(async (tx: Db) => {
      const head = await this.c.store.get('schedule', scheduleId, scope, tx);
      if (!head) return false;
      head.consecutiveFailures = ok ? 0 : (head.consecutiveFailures ?? 0) + 1;
      await this.c.store.put('schedule', head, scope, tx);
      return !ok && head.consecutiveFailures >= limit;
    });
    if (tripped) await this.pause(scope, scheduleId, 'failures');
  }
}

/**
 * Pauses an active schedule inside the caller's exclusive transaction and records why. An update-available pause
 * also says so in its own event. Deprovisioning the owner pauses with 'owner-left'.
 */
export async function pauseSchedule(c: Context, scope: Scope, scheduleId: string, reason: string, tx: Db) {
  const head = await c.store.get('schedule', scheduleId, scope, tx);
  if (head?.status !== 'active') return;
  const revision = (await c.store.get('schedule-revision', revisionId(head.id, head.approvedVersion), scope, tx))!;
  Object.assign(head, { status: 'paused', pauseReason: reason });
  await c.store.put('schedule', head, scope, tx);
  const actor = service(scope.workspace);
  if (reason === 'update-available') await scheduleEvent(c, actor, 'schedule.update-available', head, revision, {}, tx);
  await scheduleEvent(c, actor, 'schedule.paused', head, revision, { reason, hint: pauseHints[reason] }, tx);
  if (reason === 'agent-retired') await revokeDelegation(c, scope, head.id, tx);
}
