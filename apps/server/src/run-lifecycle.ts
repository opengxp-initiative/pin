import { conversationOpen, previousTurn } from './run-queries.ts';
import { PrivateChats } from './private-chat.ts';
import type pg from 'pg';
import { activeRunStatuses, isActiveRun, type Policy, type ResolvedModelRoute } from '@pin/core';
import { engineEvent } from '@pin/core/events';
import { createEngine, requireContextFits, runLimits, type EngineRunner } from '@pin/runtime-pi';
import { brokerTools } from './tools.ts';
import type { Context } from './context.ts';
import { digest, requireValue, type Actor, type RecordData, type Scope } from './store.ts';
import { modelDispatch } from './model-dispatch.ts';
import { agentInstructions, agentTools } from './agent-runs.ts';
import { ChangeControl } from './change-control.ts';
import { DeltaCoalescer, recordShownText } from './run-deltas.ts';
import { lockStranded, strandedRecords } from './instance-lease.ts';
import { logWorkerError } from './logging.ts';
import { newerRun, resumeCheck, type TrailEvent } from './run-resume.ts';
import { PrivacyEnforcement } from './privacy-enforce.ts';
import { applyMask } from '@pin/privacy';

type Stop = 'cancelled' | 'interrupted';
type Ending = { status: 'completed' | 'failed' | 'cancelled' | 'interrupted'; data: Record<string, unknown> };
/** One local execution: its abort handle and the holder the run record named when it started. */
type Held = { abort: AbortController; holder?: string };

const service = (workspace: string) => ({ id: 'service', workspace });

/**
 * The run lifecycle. Every status change of a run happens here, under the run's row lock and with its Trail event:
 *
 *   queued -> running -> completed | failed        (execute, on the instance that holds the run)
 *   queued | running -> cancelled                  (cancel, on any replica; the holder observes it)
 *   queued | running -> interrupted                (stop on this instance, or recovery after its lease ran out)
 *   interrupted -> queued                          (resume, by the owner, only when replay-safe)
 *
 * Before any dispatch the run is admitted again against current authority and qualification (`admit`). Routes,
 * agents, MCP, schedules and the gateway create runs and then `start` them; none of them writes a run's status.
 */
export class RunLifecycle {
  /** The engine adapter that executes runs; tests replace it with a scripted engine. */
  engine: EngineRunner;
  private controllers = new Map<string, AbortController>();
  private privacy: PrivacyEnforcement;

  constructor(private c: Context) {
    this.engine = createEngine(c.config.runtimeEngine, { allowTestProvider: c.config.testProvider });
    this.privacy = new PrivacyEnforcement(c);
  }

  /** Re-admission before every dispatch: current model authority and egress (auth.model), then qualification. */
  async admit(actor: Actor, run: RecordData): Promise<Policy> {
    const policy = await this.c.auth.model(actor, run);
    // A software change to prompts or parameters can lapse qualification between creation and dispatch.
    await new ChangeControl(this.c).requireQualifiedRun(actor, run);
    return policy;
  }

  /** Executes a queued run on this instance in the background. A run in any other state is left alone. */
  start(run: RecordData, actor: Actor, worker = 'run') {
    if (run.status !== 'queued') return;
    void this.execute(run.id, actor).catch(e => logWorkerError(this.c.app.log, worker, e));
  }

  /**
   * A controlled run's one inference: completed -> queued with its input and sources frozen, screened as a whole,
   * then executed here. Owner only (the caller checks); admitted once, and only within the route's input limit.
   */
  async infer(actor: Actor, run: RecordData, input: string) {
    const c = this.c;
    const runId = run.id;
    requireValue(!this.isActive(runId), 'Run is already active', 409);
    await this.admit(actor, run);
    const admitted = await c.store.exclusive(async tx => {
      const current = (await c.store.get('run', runId, actor, tx))!;
      requireValue(!current.inferenceAdmittedAt, 'Inference already attempted; create a new run', 409);
      const sources = (await c.store.list('source', actor, tx)).filter(s => s.runId === runId);
      current.sourceSnapshot = sources.map(s => ({
        id: s.id,
        digest: s.digest,
        extractionDigest: s.extractionDigest,
      }));
      const combined = input + '\n\n' + sources.map(s => `Source ${s.id} (${s.digest}): ${s.text}`).join('\n');
      // Sources are sent whole or not at all: a silent cut would let the model report evidence as missing.
      const limits = runLimits(current.modelConfig, current.configManifest?.parameters?.maxOutputTokens);
      requireContextFits(combined, limits, 'Input with selected sources');
      // Screen the whole outbound text, sources included, before it is frozen or dispatched.
      const screened = await this.privacy.enforce(actor, combined, {
        profile: current.profile,
        route: current.modelConfig,
        entry: 'infer',
      });
      const { findings, placeholders } = screened.result;
      current.inferenceInput = screened.outcome.masked
        ? applyMask(combined, findings, placeholders, 0, input.length)
        : input;
      current.modelInput = screened.text;
      if (screened.outcome.decision !== 'allow') current.privacy = screened.outcome;
      current.inferenceAdmittedAt = new Date().toISOString();
      current.status = 'queued';
      current.heldBy = c.instance.id;
      await c.store.put('run', current, actor, tx);
      await c.store.event(
        actor,
        'inference.admitted',
        {
          input: current.inferenceInput,
          sourceSnapshot: current.sourceSnapshot,
          requestDigest: digest(current.modelInput),
        },
        runId,
        tx,
      );
      await this.privacy.record(actor, screened.outcome, runId, tx);
      return current;
    });
    this.start(admitted, actor);
    return admitted;
  }

  /** Whether this instance is executing the run now. */
  isActive(runId: string) {
    return this.controllers.has(runId);
  }

  /** Runs a queued run to its end and settles its record. Resolves once the outcome is recorded. */
  async execute(runId: string, actor: Actor) {
    const c = this.c;
    const run = (await c.store.get('run', runId, actor))!;
    if (run.status !== 'queued') return;
    const abort = new AbortController();
    this.controllers.set(runId, abort);
    // The engine names its own events; they are recorded under those names.
    const trail = new DeltaCoalescer((type, data) => c.store.event(actor, engineEvent(type), data, runId));
    const held = { abort, holder: run.heldBy as string | undefined };
    try {
      const result = await this.runEngine(run, actor, abort, trail);
      await trail.close();
      await this.complete(runId, actor, held, result);
    } catch (e: any) {
      // Text that could not be stored was never shown, so the partial record stays truthful without it.
      await trail.close().catch(() => undefined);
      await this.fail(runId, actor, held, e);
    } finally {
      this.controllers.delete(runId);
    }
  }

  /**
   * queued | running -> cancelled. The record is the signal: the replica executing the run observes it on its next
   * heartbeat or model attempt; a run executing here stops at once.
   */
  async cancel(actor: Actor, runId: string, details: Record<string, unknown>) {
    const c = this.c;
    const cancelled = await c.store.transaction(async tx => {
      const current = await this.locked(actor, runId, tx);
      requireValue(isActiveRun(current), 'Run is already terminal', 409);
      current.status = 'cancelled';
      // The executing replica adds text it still flushes when it stops; this covers a holder that is gone.
      await recordShownText(c.store, current, tx);
      await c.store.put('run', current, actor, tx);
      await c.store.event(actor, 'run.cancelled', details, runId, tx);
      return current;
    });
    this.stop(runId, 'cancelled');
    return cancelled;
  }

  /** Cancels these runs (one that ended meanwhile stays as it is) and waits briefly until local ones recorded it. */
  async cancelAll(actor: Actor, runIds: string[], details: Record<string, unknown>, graceMs: number) {
    for (const runId of runIds) await this.cancel(actor, runId, details).catch(() => undefined);
    // A run whose record could not be cancelled still stops here; its end is then recorded as cancelled.
    for (const runId of runIds) this.stop(runId, 'cancelled');
    await this.waitStopped(runIds, graceMs);
  }

  /** The replay check shown with an interrupted run; undefined for any other status. */
  async resumeCheck(
    actor: Actor,
    run: RecordData,
    events: TrailEvent[],
    client: pg.Pool | pg.PoolClient = this.c.store.pool,
  ) {
    if (run.status !== 'interrupted') return undefined;
    if (!(await conversationOpen(client, actor, run.conversationId)))
      return resumeCheck({ ...run, erased: true }, events, false);
    return resumeCheck(run, events, await newerRun(client, actor, run));
  }

  /**
   * interrupted -> queued, held and executed here. On the owner's request only and only when every tool the run
   * started is replay-safe; authority, qualification, budget and agent approval are checked again as for any run.
   */
  async resume(actor: Actor, run: RecordData) {
    const c = this.c;
    requireValue(!this.isActive(run.id), 'Run is already active', 409);
    await this.admit(actor, run);
    const resumed = await c.store.transaction(async tx => {
      // Expiry takes the Trail before deleting due runs. Follow that order and never wait
      // on a concurrent stamp or another writer while holding the Trail.
      await c.store.lockChain(actor.workspace, tx);
      const current = await this.locked(actor, run.id, tx, 'skip');
      const events = await c.store.events(actor.workspace, run.id, 0, tx);
      const check = await this.resumeCheck(actor, current, events, tx);
      requireValue(check, 'Only an interrupted run can be resumed', 409);
      requireValue(check.resumable, check.reason, 409);
      if (current.private) await new PrivateChats(c).requireAvailable(actor, await c.auth.policy(actor, tx), tx);
      const shown = current.partialOutput;
      current.resumeCount = (current.resumeCount ?? 0) + 1;
      Object.assign(current, { status: 'queued', heldBy: c.instance.id });
      delete current.partialOutput;
      delete current.error;
      await c.store.put('run', current, actor, tx);
      // The text shown before the interruption moves to this event; the run record then holds the new attempt.
      const data = { resume: current.resumeCount, tools: check.tools, reason: check.reason, partialOutput: shown };
      await c.store.event(actor, 'run.resumed', data, run.id, tx);
      return current;
    });
    this.start(resumed, actor);
    return resumed;
  }

  /**
   * queued | running -> interrupted for runs whose holding instance is gone, never a live replica's. Nothing is
   * replayed; an expired lease means "outcome unknown", never "safe to redo". `unheld` (startup only) also takes runs
   * that predate instance leases.
   */
  async recover(unheld = true) {
    for (const row of await strandedRecords(this.c.store, 'run', `data->>'status' IN ('queued', 'running')`, unheld))
      await this.interruptStranded(row);
  }

  /**
   * Heartbeat: aborts local runs that were cancelled on any replica, or interrupted by recovery after this instance
   * lost its lease. Polling (not LISTEN/NOTIFY) because it needs no dedicated connection and loses nothing while
   * the database connection is down; `requireHeld` re-checks before every model attempt regardless.
   */
  async observeStops() {
    if (!this.controllers.size) return;
    const rows = await this.c.store.pool.query(
      `SELECT id, data->>'status' AS status FROM records
       WHERE kind='run' AND id = ANY($1) AND data->>'status' NOT IN ('queued', 'running')`,
      [[...this.controllers.keys()]],
    );
    for (const row of rows.rows) this.stop(row.id, row.status === 'cancelled' ? 'cancelled' : 'interrupted');
  }

  /** Clean shutdown or lost lease: every local run ends `interrupted`. Waits briefly for them to record it. */
  async stopAll(graceMs = 5000) {
    const runIds = [...this.controllers.keys()];
    for (const runId of runIds) this.stop(runId, 'interrupted');
    await this.waitStopped(runIds, graceMs);
  }

  private stop(runId: string, reason: Stop) {
    this.controllers.get(runId)?.abort(reason);
  }

  private async waitStopped(runIds: string[], graceMs: number) {
    const deadline = Date.now() + graceMs;
    while (runIds.some(runId => this.controllers.has(runId)) && Date.now() < deadline)
      await new Promise(resolve => setTimeout(resolve, 25));
  }

  private async runEngine(run: any, actor: Actor, abort: AbortController, trail: DeltaCoalescer) {
    const c = this.c;
    const runId = run.id;
    const previous = await this.previousRun(run, actor);
    const policy = await this.admit(actor, run);
    const instructions = await agentInstructions(c, actor, run);
    await this.markRunning(run, actor);
    const route = run.modelConfig as ResolvedModelRoute;
    const dispatch = await modelDispatch(c, actor, route, {
      runId,
      outputCap: frozenOutputCap(run),
      authorize: async () => {
        await c.auth.model(actor, run);
        await this.requireHeld(run, abort);
      },
    });
    return this.engine.run(
      {
        runId,
        input: run.modelInput ?? run.input,
        model: run.model,
        route,
        preset: run.preset,
        instructions,
        signal: abort.signal,
        ...dispatch.target,
        sessionEntries: previous?.sessionEntries,
        tools: agentTools(run, brokerTools(c, actor, run), policy.tools),
      },
      { onEvent: (type: string, data: unknown) => trail.event(type, data), ...dispatch.callbacks },
    );
  }

  // History carries over only when the frozen configuration is unchanged.
  private async previousRun(run: any, actor: Actor) {
    const c = this.c;
    const prior = await previousTurn(c.store, actor, run);
    if (!prior) return undefined;
    if (prior.configHash === run.configHash) return (await c.store.openMany('run', [prior], actor.workspace))[0];
    await c.store.event(
      actor,
      'context.config-changed',
      {
        previousRunId: prior.id,
        historyAdmitted: false,
        reason: 'Frozen configurations differ; explicit new run has empty history',
      },
      run.id,
    );
    return undefined;
  }

  /** queued -> running under a row lock, so a cancel that committed first is never overwritten. */
  private async markRunning(run: RecordData, actor: Actor) {
    await this.c.store.transaction(async tx => {
      const current = await this.locked(actor, run.id, tx);
      requireValue(current.status === 'queued', 'Run cancelled', 409);
      current.status = run.status = 'running';
      await this.c.store.put('run', current, actor, tx);
      await this.c.store.event(actor, 'run.started', {}, run.id, tx);
    });
  }

  /**
   * Before every model attempt: the run is still running, still held here, and this instance's lease is live.
   * Otherwise it was cancelled (any replica) or recovered elsewhere, and no further attempt is sent.
   */
  private async requireHeld(run: RecordData, abort: AbortController) {
    const c = this.c;
    const row = (
      await c.store.pool.query(
        `SELECT data->>'status' AS status, data->>'heldBy' AS holder FROM records WHERE kind='run' AND workspace=$1 AND id=$2`,
        [run.workspace, run.id],
      )
    ).rows[0];
    if (row?.status === 'cancelled') abort.abort('cancelled');
    else if (row?.status !== 'running' || row.holder !== c.instance.id || !(await c.instance.isLive()))
      abort.abort('interrupted');
    requireValue(!abort.signal.aborted, 'Run cancelled', 409);
  }

  private async complete(runId: string, actor: Actor, held: Held, result: any) {
    await this.finish(runId, actor, held, current => {
      const status = endStatus(current, held.abort, 'completed');
      // A result after recovery interrupted the run is not recorded as if the run had continued.
      if (status === 'interrupted') return { status, data: { reason: 'Result arrived after the run was interrupted' } };
      Object.assign(current, result);
      return { status, data: { output: result.output, piSessionId: result.piSessionId } };
    });
  }

  private async fail(runId: string, actor: Actor, held: Held, e: any) {
    const error = String(e.message ?? 'Run failed').replace(/sk-[\w-]+/g, '[redacted]');
    await this.finish(runId, actor, held, current => {
      current.error = error;
      return { status: endStatus(current, held.abort, 'failed'), data: { error } };
    });
  }

  private async finish(runId: string, actor: Actor, held: Held, end: (current: RecordData) => Ending) {
    const c = this.c;
    await c.store.transaction(async tx => {
      const current = await this.locked(actor, runId, tx);
      // Recovered and resumed under another holder while this execution was stalled: the record is that
      // execution's now, and this late ending must not overwrite it.
      if (current.heldBy !== held.holder)
        return void c.app.log.warn({ runId }, 'late run ending dropped; the run was resumed under another holder');
      const { status, data } = end(current);
      current.status = status;
      // A run that ended without its full answer keeps what its viewers saw.
      if (status !== 'completed' && !current.output) await recordShownText(c.store, current, tx);
      await c.store.put('run', current, actor, tx);
      await c.store.event(actor, `run.${status}`, data, runId, tx);
    });
  }

  /** queued | running -> interrupted for a run whose holder is gone; a run that finished meanwhile is left alone. */
  private async interruptStranded(row: Scope & { id: string }) {
    const store = this.c.store;
    await store.transaction(async tx => {
      const run = await lockStranded(store, tx, 'run', row, [...activeRunStatuses]);
      if (!run) return;
      run.status = 'interrupted';
      await recordShownText(store, run, tx);
      await store.put('run', run, row, tx);
      await store.event(
        service(row.workspace),
        'run.interrupted',
        { reason: 'Server instance stopped or lost its lease; no automatic replay' },
        run.id,
        tx,
      );
    });
  }

  /** The run under its row lock for the rest of `tx`. */
  private async locked(actor: Actor, runId: string, tx: pg.PoolClient, conflict: 'wait' | 'skip' = 'wait') {
    const locked = await tx.query(
      `SELECT 1 FROM records WHERE kind='run' AND workspace=$1 AND id=$2 FOR UPDATE ${conflict === 'skip' ? 'SKIP LOCKED' : ''}`,
      [actor.workspace, runId],
    );
    requireValue(locked.rowCount, 'Run is busy or no longer available. Reload before retrying.', 409);
    return (await this.c.store.get('run', runId, actor, tx))!;
  }
}

/** A run another party already ended (a cancel on any replica, recovery) keeps that status. */
function endStatus(current: RecordData, abort: AbortController, normal: string) {
  if (['cancelled', 'interrupted'].includes(current.status)) return current.status;
  if (!abort.signal.aborted) return normal;
  return abort.signal.reason === 'cancelled' ? 'cancelled' : 'interrupted';
}

/** Output cap frozen into the run's manifest; runs from before configurable limits were held to 1,024. */
function frozenOutputCap(run: any): number {
  return run.configManifest?.parameters?.maxOutputTokens ?? 1024;
}
