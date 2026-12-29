import type pg from 'pg';
import type { Store, RecordData, Scope, Actor } from './store.ts';
import { requireValue } from './store.ts';
import type { ResolvedModelRoute } from '@pin/core';
import {
  demoCredentialId,
  exhaustedMessage,
  layerSpend,
  periodSettings,
  resolveLayers,
  spentTotal,
  type Layer,
} from './budget-layers.ts';
import { periodEnd, periodStart } from './budget-period.ts';
import { admissionPricing, chargesBudget } from './registry-model.ts';
import { raiseThresholds } from './budget-alerts.ts';
import { reservationsView, statusView } from './budget-views.ts';
import { holderGone, type InstanceLease } from './instance-lease.ts';
/** Prices come from the Registry revision frozen into the run. */
export interface Pricing {
  inputPricePerMillion: number;
  outputPricePerMillion: number;
  /** Secret name of the route's credential. Absent or `deepseek` means the shared demo key. */
  credentialRef?: string | null;
}
export type Purpose = 'interactive' | 'schedule' | 'qualification';
export interface AdmitInput {
  actor: Actor;
  runId: string;
  /** Becomes the reservation id; `settle` and `reconcile` address it. */
  attemptId: string;
  estimateUsd: number;
  purpose?: Purpose;
  scheduleId?: string;
  /** A scheduled run's cap per firing; admitted as its own layer over all of the run's attempts. */
  firingCapUsd?: number;
  credentialRef?: string | null;
  /** The attempt record kept with the reservation. */
  record?: RecordData;
}
export interface Admission {
  reservationId: string;
  reservedUsd: number;
  layers: { scope: string; subjectId: string; capUsd: number; remainingUsd: number }[];
}
const isDemoKey = (credentialRef?: string | null) => !credentialRef || credentialRef === 'deepseek';
export class Budget {
  /** Replaceable clock so period resets are testable. */
  now: () => Date = () => new Date();
  /** Without a lease (tools and tests) reservations carry no holder and any sweep treats them as stranded. */
  constructor(
    private store: Store,
    private lease?: InstanceLease,
  ) {}
  /** The workspace's current budget period by this ledger's clock: [start, end). */
  async period(scope: Scope) {
    const settings = await periodSettings(this.store, scope);
    const now = this.now();
    return { from: periodStart(now, settings), to: periodEnd(now, settings) };
  }
  /**
   * Books the model attempts of one run for the engine: on a paid route each attempt is reserved through admission
   * and settled with its usage; on an unpaid route both are Trail events only.
   */
  meter(actor: Actor, route: ResolvedModelRoute, runId: string, options: { purpose?: Purpose } = {}) {
    const paid = chargesBudget(route);
    const pricing = admissionPricing(route);
    return {
      /** Whether attempts reserve budget (paid routes) rather than only being recorded. */
      reserves: paid,
      attempt: async (attempt: RecordData) => {
        if (paid) await this.reserve(attempt, actor, pricing, options);
        else await this.store.event(actor, 'model.attempt', attempt, runId);
      },
      settle: async (result: RecordData) => {
        if (paid) await this.settle(result, actor, pricing);
        else await this.store.event(actor, 'model.settled', result, runId);
      },
    };
  }
  status(scope: Scope) {
    return statusView(this.store, scope);
  }
  reservations(scope: Scope) {
    return reservationsView(this.store, scope);
  }
  /**
   * Background worker: a held reservation whose holder's lease ran out has no live attempt; its provider-side cost
   * is unknown, so it becomes uncertain (invariant 11: it keeps counting until reconciled). Live holders' are untouched.
   */
  async markStrandedUncertain(unheld = true) {
    await this.store.exclusive(async c => {
      const rows = (
        await c.query(
          `UPDATE reservations SET status='uncertain' WHERE status='held' AND ${holderGone('held_by', unheld)}
           RETURNING id,run_id,amount,workspace`,
        )
      ).rows;
      for (const row of rows) {
        await this.store.event(
          { id: 'service', workspace: row.workspace },
          'budget.uncertain',
          {
            attemptId: row.id,
            amount: Number(row.amount),
            reason: 'Server instance stopped or lost its lease during the attempt; no automatic retry',
          },
          row.run_id,
          c,
        );
      }
    });
  }
  async reconcile(
    reservationId: string,
    input: { actualUsd: number; basis: string; reason: string },
    actor: Actor,
    isActive: (runId: string) => boolean,
  ) {
    return this.store.exclusive(async c => {
      const row = (
        await c.query(
          `SELECT *, ${holderGone('held_by')} AS holder_gone FROM reservations
           WHERE id=$1 AND workspace=$2 AND tenant=$3 FOR UPDATE`,
          [reservationId, actor.workspace, actor.tenant],
        )
      ).rows[0];
      requireValue(row, 'Reservation not found', 404);
      // A held reservation is stranded when its holder is gone, or is this instance and the run is no longer here.
      // Another live replica's attempt is still running there and cannot be reconciled from here.
      const local = row.held_by === this.lease?.id && !isActive(row.run_id);
      const stranded = row.status === 'held' && (row.holder_gone || local);
      requireValue(
        row.status === 'uncertain' || stranded,
        'Only an uncertain or interrupted reservation can be reconciled',
        409,
      );
      const reconciliation = {
        actualUsd: input.actualUsd,
        basis: input.basis,
        reason: input.reason,
        by: actor.id,
        at: new Date().toISOString(),
      };
      await c.query(`UPDATE reservations SET actual=$2,status='reconciled',data=data||$3::jsonb WHERE id=$1`, [
        reservationId,
        input.actualUsd,
        JSON.stringify({ reconciliation }),
      ]);
      await this.store.event(
        actor,
        'budget.reconciled',
        { attemptId: reservationId, reservedUsd: Number(row.amount), previousStatus: row.status, ...reconciliation },
        row.run_id,
        c,
      );
      return {
        id: reservationId,
        runId: row.run_id,
        reservedUsd: Number(row.amount),
        actualUsd: input.actualUsd,
        status: 'reconciled',
        reconciliation,
      };
    });
  }
  /**
   * Single admission point. Under one lock it checks every applicable layer (individual, primary team, workspace and,
   * for the shared demo key, the credential cap), then inserts one reservation carrying all of them.
   * Spend that is held or uncertain counts in full against every layer until it is settled or reconciled.
   */
  async admit(input: AdmitInput): Promise<Admission> {
    const { actor, attemptId, runId } = input;
    requireValue(
      Number.isFinite(input.estimateUsd) && input.estimateUsd > 0,
      'Cumulative dispatch budget exhausted',
      402,
    );
    const demoKey = isDemoKey(input.credentialRef);
    return this.store.exclusive(async c => {
      // No paid dispatch from an instance whose lease ran out: its work may already be recovered elsewhere.
      if (this.lease)
        requireValue(await this.lease.isLive(c), 'This server instance lost its lease; the attempt was not sent', 503);
      const now = this.now();
      const firing = input.firingCapUsd === undefined ? undefined : { runId, capUsd: input.firingCapUsd };
      const { layers, teamId } = await resolveLayers(this.store, actor, now, demoKey, c, firing);
      await this.requireNothingHeld(c, runId, demoKey);
      const remaining = [];
      for (const layer of layers) {
        const spent = spentTotal(await layerSpend(c, actor, layer));
        requireValue(spent + input.estimateUsd <= layer.capUsd, exhaustedMessage(layer), 402);
        remaining.push({
          scope: layer.scope,
          subjectId: layer.subjectId,
          capUsd: layer.capUsd,
          remainingUsd: layer.capUsd - spent - input.estimateUsd,
        });
      }
      const record = input.record ?? { id: attemptId, runId, estimateUsd: input.estimateUsd };
      await c.query(
        `INSERT INTO reservations(id,run_id,amount,status,data,workspace,tenant,actor_id,team_id,credential,purpose,schedule_id,layers,created_at,held_by)
         VALUES($1,$2,$3,'held',$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
        [
          attemptId,
          runId,
          input.estimateUsd,
          record,
          actor.workspace,
          actor.tenant,
          actor.id,
          teamId ?? null,
          demoKey ? demoCredentialId : input.credentialRef,
          input.purpose ?? 'interactive',
          input.scheduleId ?? null,
          JSON.stringify(layers.map(layerRef)),
          now,
          this.lease?.id ?? null,
        ],
      );
      await this.store.event(
        actor,
        'budget.reserved',
        { attemptId, amount: input.estimateUsd, purpose: input.purpose ?? 'interactive', layers: layers.map(layerRef) },
        runId,
        c,
      );
      await raiseThresholds(this.store, actor, layers, runId, c);
      return { reservationId: attemptId, reservedUsd: input.estimateUsd, layers: remaining };
    });
  }

  /** A quick, non-binding refusal at the moment a person sends, so the message appears where they type. */
  async precheck(actor: Actor, credentialRef?: string | null) {
    const { layers } = await resolveLayers(this.store, actor, this.now(), isDemoKey(credentialRef));
    for (const layer of layers.filter(l => l.scope !== 'credential')) {
      const spent = spentTotal(await layerSpend(this.store.pool, actor, layer));
      requireValue(spent < layer.capUsd, exhaustedMessage(layer), 402);
    }
  }

  // Invariant 11: the shared demo key serves one paid request at a time; any route serves one per run.
  private async requireNothingHeld(c: pg.PoolClient, runId: string, demoKey: boolean) {
    const held = await c.query(
      `SELECT 1 FROM reservations WHERE status='held' AND (run_id=$1 OR ($2 AND COALESCE(credential,'${demoCredentialId}')='${demoCredentialId}')) LIMIT 1`,
      [runId, demoKey],
    );
    requireValue(!held.rowCount, 'A paid attempt is active or interrupted; reconcile it before dispatch', 409);
  }

  /** Compatible entry point of the run engine: prices the attempt at twice its token bounds, then admits it. */
  async reserve(
    attempt: RecordData,
    actor: Actor,
    price: Pricing,
    options: { purpose?: Purpose; scheduleId?: string } = {},
  ) {
    const run = options.purpose ? undefined : await this.store.get('run', attempt.runId, actor);
    const scheduleId = options.scheduleId ?? run?.scheduleId ?? run?.schedule?.id;
    const estimateUsd =
      ((attempt.inputTokensBound * price.inputPricePerMillion +
        attempt.outputTokensBound * price.outputPricePerMillion) /
        1e6) *
      2;
    await this.admit({
      actor,
      runId: attempt.runId,
      attemptId: attempt.id,
      estimateUsd,
      purpose: options.purpose ?? (scheduleId ? 'schedule' : 'interactive'),
      scheduleId,
      firingCapUsd: firingCapOf(run),
      credentialRef: price.credentialRef,
      record: attempt,
    });
  }

  async settle(result: RecordData, actor: Actor, price: Pricing) {
    await this.store.exclusive(async c => {
      const row = (
        await c.query('SELECT * FROM reservations WHERE id=$1 AND workspace=$2 AND tenant=$3 FOR UPDATE', [
          result.id,
          actor.workspace,
          actor.tenant,
        ])
      ).rows[0];
      requireValue(row, 'Missing admission reservation', 500);
      const identity = {
        ...(result.configuredItemId && { configuredItemId: result.configuredItemId }),
        ...(result.identityIssue && { identityIssue: result.identityIssue }),
      };
      const usage = result.usage;
      const actual = usage
        ? ((Number(usage.input) + Number(usage.cacheRead ?? 0) + Number(usage.cacheWrite ?? 0)) *
            price.inputPricePerMillion +
            Number(usage.output) * price.outputPricePerMillion) /
          1e6
        : undefined;
      const known = result.outcome === 'completed' && actual !== undefined && Number.isFinite(actual) && actual >= 0;
      // A late result (the attempt outlived its instance's lease) may resolve an uncertain reservation, but never
      // overwrite an administrator's reconciliation; it is kept as a Trail event beside it.
      if (!['held', 'uncertain'].includes(row.status))
        return void (await this.store.event(
          actor,
          'budget.late-result',
          { attemptId: result.id, actual: known ? actual : null, ...identity, keptStatus: row.status },
          row.run_id,
          c,
        ));
      await c.query('UPDATE reservations SET actual=$2,status=$3,data=data||$4::jsonb WHERE id=$1', [
        result.id,
        known ? actual : null,
        known ? 'settled' : 'uncertain',
        JSON.stringify(result),
      ]);
      await this.store.event(
        actor,
        known ? 'budget.settled' : 'budget.uncertain',
        { attemptId: result.id, actual: known ? actual : null, ...identity },
        row.run_id,
        c,
      );
      await raiseThresholds(this.store, actor, row.layers.map(layerOf), row.run_id, c);
    });
  }
}

/** The per-firing cap a scheduled run was created with. Runs fired before it was recorded fall back to none. */
const firingCapOf = (run: RecordData | undefined) => {
  const cap = run?.schedule?.capUsdPerFiring;
  return typeof cap === 'number' ? cap : undefined;
};

const layerRef = (layer: Layer) => ({
  scope: layer.scope,
  subjectId: layer.subjectId,
  capUsd: layer.capUsd,
  periodStart: layer.periodStart?.toISOString() ?? null,
  periodEnd: layer.periodEnd?.toISOString() ?? null,
});
const layerOf = (ref: ReturnType<typeof layerRef>): Layer => ({
  ...ref,
  periodStart: ref.periodStart ? new Date(ref.periodStart) : null,
  periodEnd: ref.periodEnd ? new Date(ref.periodEnd) : null,
});
