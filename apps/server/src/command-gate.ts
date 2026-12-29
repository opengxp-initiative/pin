import { z } from 'zod';
import type pg from 'pg';
import type { FixtureConnector } from '@pin/runtime-pi';
import type { Context } from './context.ts';
import { canOpenRun } from './access.ts';
import { lockStranded, strandedRecords } from './instance-lease.ts';
import { digest, id, requireValue, type Actor, type RecordData, type Scope } from './store.ts';

const SWEEP_MS = 15000;
const service = (workspace: string) => ({ id: 'service', workspace });

const deviceObservation = z.object({
  status: z.enum(['succeeded', 'failed']),
  digest: z.string().optional(),
  destination: z.string().optional(),
  error: z.string().max(2000).optional(),
});
const humanRequest = z.object({ reason: z.string().max(2000).optional() });

/**
 * The command gate (invariant 6). An approved proposal becomes a command; from then on the command and its proposal
 * always carry the same status, and only this module writes it (drafting and the reviewer's decision, before any
 * command exists, stay in proposals.ts):
 *
 *   approved | failed -> executing                  (execute; a failed command may be retried)
 *   executing -> succeeded | failed | uncertain     (receipt from the executor)
 *   executing -> uncertain                          (device window expired, or the holding instance is gone)
 *   uncertain -> succeeded | failed                 (reconciliation against the executor's own record)
 *
 * The executors are the fixture service (a server-side write) and the paired native device (a document write).
 * Nothing is retried automatically: an unknown outcome stays `uncertain` until someone reconciles it.
 */
export class CommandGate {
  constructor(
    private c: Context,
    private fixture: FixtureConnector,
  ) {}

  /** Background worker: expires device commands that outlived their window. */
  start() {
    this.c.workers.every('command-gate', SWEEP_MS, () => this.sweep());
  }

  async sweep() {
    for (const command of await this.c.store.listAcrossWorkspaces('command')) await this.expireStale(command);
  }

  /**
   * Admits an approved proposal and dispatches it. A fixture write is sent now; a document write is handed to the
   * paired device, which reports its receipt. Every attempt, a retry included, re-checks authority, policy version,
   * source revisions and the staged content.
   */
  async execute(actor: Actor, run: RecordData, proposal: RecordData) {
    const { command, current, retry } = await this.admit(actor, run, proposal);
    if (current.kind === 'document') {
      return {
        commandId: command.id,
        attempt: command.attempts,
        proposal: { ...current, rawBase64: (await this.c.artifacts.read(current.digest)).toString('base64') },
        expiresAt: command.expiresAt,
      };
    }
    return this.dispatchFixture(actor, command, current, retry);
  }

  /** executing -> the executor's outcome. Anything but `succeeded` or `failed` is recorded as `uncertain`. */
  async receipt(actor: Actor, command: RecordData, receipt: RecordData) {
    return this.c.store.exclusive(async tx => {
      const current = (await this.c.store.get('command', command.id, actor, tx))!;
      requireValue(current.status === 'executing', 'Command is terminal', 409);
      const status: 'succeeded' | 'failed' | 'uncertain' = ['succeeded', 'failed'].includes(receipt.status)
        ? receipt.status
        : 'uncertain';
      current.status = status;
      current.receipt = receipt;
      await this.writePair(actor, current, tx);
      await this.c.store.event(actor, `command.${status}`, { commandId: current.id, receipt }, current.runId, tx);
      return current;
    });
  }

  /** Moves a native-device command that outlived its window to `uncertain`. Returns the current record. */
  async expireStale(command: RecordData | undefined) {
    const c = this.c;
    const stale = command && command.status === 'executing' && command.deviceId && Date.now() > command.expiresAt;
    if (!stale) return command;
    const scope = await c.store.requireScope(command.workspace);
    return c.store.exclusive(async tx => {
      const current = (await c.store.get('command', command.id, scope, tx))!;
      if (current.status !== 'executing' || Date.now() <= current.expiresAt) return current;
      current.status = 'uncertain';
      const proposal = await this.writePair(scope, current, tx);
      const reason = 'Device did not report before the command expired; no automatic retry';
      await c.store.event(
        service(current.workspace),
        'command.uncertain',
        { commandId: current.id, proposalId: proposal.id, reason },
        current.runId,
        tx,
      );
      return current;
    });
  }

  /**
   * uncertain -> succeeded | failed, from the executor's own record: the fixture service's retained receipt, or the
   * paired device's observation of the destination. A person may reconcile only commands of runs they can open.
   */
  async reconcile(actor: Actor, commandId: string, body: unknown) {
    const command = await this.expireStale(await this.c.store.get('command', commandId, actor));
    requireValue(command && command.workspace === actor.workspace, 'Command not found', 404);
    if (actor.credentialKind !== 'device') {
      const run = await this.c.store.get('run', command.runId, actor);
      requireValue(run && canOpenRun(actor, run), 'Command access denied', 403);
    }
    requireValue(command.status === 'uncertain', 'Only an uncertain command can be reconciled', 409);
    if (actor.credentialKind === 'device') return this.reconcileDevice(actor, command, deviceObservation.parse(body));
    requireValue(!command.deviceId, 'Native writes can only be reconciled by the paired device', 403);
    humanRequest.parse(body);
    return this.reconcileFixture(actor, command);
  }

  /** executing -> uncertain for commands whose holding instance is gone (invariant 6); never a live replica's. */
  async recoverStranded(unheld: boolean) {
    const store = this.c.store;
    for (const row of await strandedRecords(store, 'command', `data->>'status' = 'executing'`, unheld))
      await store.exclusive(async tx => {
        const command = await lockStranded(store, tx, 'command', row, ['executing']);
        if (!command) return;
        command.status = 'uncertain';
        const proposal = await this.writePair(row, command, tx);
        await store.event(
          service(row.workspace),
          'command.uncertain',
          {
            commandId: command.id,
            proposalId: proposal.id,
            reason: 'Server instance stopped or lost its lease during dispatch; no automatic retry',
          },
          command.runId,
          tx,
        );
      });
  }

  private async admit(actor: Actor, run: RecordData, proposal: RecordData) {
    const c = this.c;
    return c.store.exclusive(async tx => {
      const current = (await c.store.get('proposal', proposal.id, actor, tx))!;
      const previous = current.commandId ? await c.store.get('command', current.commandId, actor, tx) : undefined;
      const retry = current.status === 'failed' && previous?.status === 'failed';
      requireValue(
        current.status === 'approved' || retry,
        'Proposal is not approved, is still uncertain or executing, or already succeeded',
        409,
      );
      await this.verifyAdmissible(actor, run, current);
      const command = retry ? previous! : newCommand(actor, run, current);
      command.status = 'executing';
      command.expiresAt = Date.now() + 60000;
      command.attempts = retry ? (previous!.attempts ?? 1) + 1 : 1;
      // If this instance stops before the outcome is recorded, the attempt becomes uncertain (invariant 6).
      command.heldBy = c.instance.id;
      current.commandId = command.id;
      await this.writePair(actor, command, tx, current);
      if (!retry)
        await c.store.event(
          actor,
          'command.admitted',
          { commandId: command.id, proposalId: current.id, digest: current.digest, destination: current.destination },
          run.id,
          tx,
        );
      await c.store.event(
        actor,
        'command.attempt',
        { commandId: command.id, proposalId: current.id, attempt: command.attempts, retryOfFailure: retry },
        run.id,
        tx,
      );
      return { command, current, retry };
    });
  }

  private async verifyAdmissible(actor: Actor, run: RecordData, current: RecordData) {
    const c = this.c;
    const policy = await c.auth.authorize(actor, run, current.kind === 'document' ? 'documents.write' : 'apps.write');
    requireValue(
      policy.destinations.includes(current.kind === 'document' ? 'granted-folder' : 'fixture'),
      'Destination revoked',
      403,
    );
    const reviewer = await c.store.get('user', current.reviewedBy, actor);
    requireValue(
      reviewer?.active && ['admin', 'reviewer'].includes(reviewer.role) && reviewer.scopes.includes('gates:decide'),
      'Reviewer authority revoked',
      403,
    );
    requireValue(
      current.reviewPolicyVersion === policy.version,
      'Policy changed after review; create and review a new proposal',
      409,
    );
    if (current.kind === 'document') {
      requireValue(
        actor.credentialKind === 'device' && actor.deviceId === current.deviceId,
        'Only paired native device may write documents',
        403,
      );
      await c.grant(actor, current.deviceId, current.grantId);
    }
    for (let i = 0; i < current.sourceIds.length; i++) {
      const source = await c.store.get('source', current.sourceIds[i], actor);
      requireValue(source?.digest === current.sourceDigests[i], 'Source revision changed', 409);
    }
    requireValue(
      digest(await c.artifacts.read(current.digest)) === current.digest,
      'Staged content integrity failure',
      409,
    );
  }

  private async dispatchFixture(actor: Actor, command: RecordData, proposal: RecordData, retry: boolean) {
    try {
      // A retry may only write when the service confirms it holds no receipt for this command ID.
      if (retry) {
        const existing = await this.fixture.receipt(command.id);
        if (existing) {
          verifyFixtureReceipt(command, existing);
          return this.receipt(actor, command, existing);
        }
      }
      const receipt = await this.fixture.write({
        recordId: proposal.destination,
        content: proposal.content,
        commandId: command.id,
        expectedDigest: proposal.destinationDigest ?? undefined,
        retryAfterReconciliation: retry,
      });
      return this.receipt(actor, command, receipt);
    } catch (e: any) {
      return this.receipt(actor, command, { status: 'uncertain', error: e.message });
    }
  }

  private async reconcileFixture(actor: Actor, command: RecordData) {
    let receipt;
    try {
      receipt = await this.fixture.receipt(command.id);
    } catch {
      throw Object.assign(new Error('Fixture service could not confirm the outcome; the command stays uncertain'), {
        statusCode: 503,
      });
    }
    if (!receipt)
      return this.settle(actor, command, {
        status: 'failed',
        basis: 'fixture-receipt-absent',
        error: 'No receipt retained; write was not submitted',
      });
    verifyFixtureReceipt(command, receipt);
    return this.settle(actor, command, { status: 'succeeded', basis: 'fixture-receipt', receipt });
  }

  private async reconcileDevice(actor: Actor, command: RecordData, observed: z.infer<typeof deviceObservation>) {
    requireValue(command.deviceId && command.deviceId === actor.deviceId, 'Wrong executor for reconciliation', 403);
    if (observed.status === 'succeeded') {
      requireValue(
        observed.digest === command.digest && observed.destination === command.destination,
        'Observed revision mismatch',
        409,
      );
    }
    return this.settle(actor, command, { ...observed, basis: 'device-observation' });
  }

  private async settle(actor: Actor, command: RecordData, outcome: RecordData) {
    return this.c.store.exclusive(async tx => {
      const current = (await this.c.store.get('command', command.id, actor, tx))!;
      requireValue(current.status === 'uncertain', 'Command was already resolved', 409);
      const previousReceipt = current.receipt;
      current.status = outcome.status;
      current.receipt = outcome;
      current.reconciledBy = actor.id;
      const proposal = await this.writePair(actor, current, tx);
      await this.c.store.event(
        actor,
        'command.reconciled',
        { commandId: current.id, proposalId: proposal.id, attempt: current.attempts ?? 1, outcome, previousReceipt },
        current.runId,
        tx,
      );
      return current;
    });
  }

  /** Writes the command and gives its proposal the same status, inside the caller's exclusive transaction. */
  private async writePair(scope: Scope, command: RecordData, tx: pg.PoolClient, proposal?: RecordData) {
    const store = this.c.store;
    const paired = proposal ?? (await store.get('proposal', command.proposalId, scope, tx))!;
    paired.status = command.status;
    await store.put('command', command, scope, tx);
    await store.put('proposal', paired, scope, tx);
    return paired;
  }
}

/** Throws unless a retained fixture receipt proves this exact command wrote this exact content. */
function verifyFixtureReceipt(command: RecordData, receipt: RecordData) {
  const matches =
    receipt.commandId === command.id &&
    receipt.status === 'succeeded' &&
    receipt.digest === command.digest &&
    receipt.record?.id === command.destination;
  requireValue(matches, 'Fixture receipt does not match this command; it stays uncertain', 409);
}

function newCommand(actor: Actor, run: RecordData, proposal: RecordData): RecordData {
  return {
    id: id(),
    runId: run.id,
    proposalId: proposal.id,
    workspace: actor.workspace,
    deviceId: proposal.deviceId,
    digest: proposal.digest,
    destination: proposal.destination,
    status: 'executing',
    attempts: 0,
    expiresAt: 0,
    createdAt: new Date().toISOString(),
  };
}
