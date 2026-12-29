import { z } from 'zod';
import { Context } from './context.ts';
import { requireValue, type RecordData, type Actor } from './store.ts';
import type { CommandGate } from './command-gate.ts';
import { ProposalCreation } from './proposal-create.ts';
import { ProposalRevisions } from './proposal-rebind.ts';
import { proofFields, proofOf } from './fresh-auth.ts';
import { purposes } from '@pin/core';
import { canOpenRun } from './access.ts';
import { uploadBody } from './body-limits.ts';

/** Proposal and gate routes: drafting, the reviewer's decision, and the command routes of the command gate. */
export class Proposals {
  private creation: ProposalCreation;

  constructor(
    private c: Context,
    private gate: CommandGate,
  ) {
    this.creation = new ProposalCreation(c);
  }

  routes() {
    const c = this.c;
    new ProposalRevisions(c, this.creation).routes();
    c.app.post('/api/v1/runs/:id/proposals', uploadBody, async req => {
      const { actor, run } = await c.ownRun(req, 'proposals:write');
      return this.create(actor, run, c.body(req));
    });
    c.app.get('/api/v1/proposals/:id', req => this.detail(req));
    c.app.post('/api/v1/proposals/:id/decision', req => this.decide(req));
    c.app.post('/api/v1/proposals/:id/execute', async req => {
      const { actor, run, proposal } = await c.proposal(req, 'commands:execute');
      requireValue(actor.id === proposal.actorId, 'Only the author executes an approved proposal', 403);
      return this.gate.execute(actor, run, proposal);
    });
    c.app.get('/api/v1/commands/:id', req => this.command(req));
    c.app.post('/api/v1/commands/:id/receipt', req => this.deviceReceipt(req));
    c.app.post('/api/v1/commands/:id/reconcile', async req => {
      const actor = await c.auth.actor(req, 'commands:execute');
      return this.gate.reconcile(actor, c.params(req).id, c.body(req));
    });
  }

  create(actor: Actor, run: RecordData, body: RecordData) {
    return this.creation.create(actor, run, body);
  }

  private async detail(req: any) {
    const { proposal } = await this.c.proposal(req, 'runs:read');
    return { ...proposal, rawBase64: (await this.c.artifacts.read(proposal.digest)).toString('base64') };
  }

  private async decide(req: any) {
    const c = this.c;
    const { actor, run, proposal } = await c.proposal(req, 'gates:decide');
    requireValue(
      ['reviewer', 'admin'].includes(actor.role) && actor.credentialKind === 'session',
      'Human reviewer session required',
      403,
    );
    const b = z
      .object({
        decision: z.enum(['approve', 'reject']),
        digest: z.string(),
        destination: z.string(),
        reason: z.string().min(3).max(2000),
        ...proofFields,
        approvalMeaning: z.string().min(3).max(1000),
      })
      .parse(c.body(req));
    // The draft's author is checked too: the run owner is not the only person who could have written it.
    requireValue(
      actor.id !== run.actorId && actor.id !== proposal.actorId,
      'Separation of duties forbids self-approval',
      403,
    );
    const freshAuth = await c.auth.requireFreshAuth(actor, proofOf(b), purposes.gateDecide(proposal.id, b.digest));
    return c.store.exclusive(async tx => {
      const current = (await c.store.get('proposal', proposal.id, actor, tx))!;
      requireValue(current.status === 'pending', 'Proposal is already decided', 409);
      requireValue(
        current.digest === b.digest && current.destination === b.destination,
        'Review does not match exact revision',
        409,
      );
      await c.auth.authorize(actor, run, current.kind === 'document' ? 'documents.write' : 'apps.write');
      current.reviewPolicyVersion = (await c.auth.policy(actor)).version;
      current.status = b.decision === 'approve' ? 'approved' : 'rejected';
      current.reviewedBy = actor.id;
      current.reviewReason = b.reason;
      current.approvalMeaning = b.approvalMeaning;
      current.reviewedAt = new Date().toISOString();
      current.freshAuth = freshAuth;
      await c.store.put('proposal', current, actor, tx);
      await c.store.event(
        actor,
        current.status === 'approved' ? 'gate.approved' : 'gate.rejected',
        {
          proposalId: current.id,
          digest: b.digest,
          destination: b.destination,
          reason: b.reason,
          approvalMeaning: b.approvalMeaning,
          reauthenticated: true,
          freshAuth,
        },
        run.id,
        tx,
      );
      return current;
    });
  }

  private async command(req: any) {
    const c = this.c;
    const a = await c.auth.actor(req, 'runs:read');
    const command = await this.gate.expireStale(await c.store.get('command', c.params(req).id, a));
    requireValue(command && command.workspace === a.workspace, 'Command not found', 404);
    const run = await c.store.get('run', command.runId, a);
    requireValue(run && canOpenRun(a, run), 'Command access denied', 403);
    return command;
  }

  private async deviceReceipt(req: any) {
    const c = this.c;
    const a = await c.auth.actor(req, 'commands:execute');
    const command = await this.gate.expireStale(await c.store.get('command', c.params(req).id, a));
    requireValue(
      command && a.credentialKind === 'device' && command.deviceId === a.deviceId && command.workspace === a.workspace,
      'Wrong executor for receipt',
      403,
    );
    requireValue(command.status === 'executing', 'Command is terminal', 409);
    const b = z
      .object({
        status: z.enum(['succeeded', 'failed', 'uncertain']),
        digest: z.string().optional(),
        destination: z.string().optional(),
        error: z.string().max(2000).optional(),
      })
      .parse(c.body(req));
    if (b.status === 'succeeded')
      requireValue(
        b.digest === command.digest && b.destination === command.destination,
        'Receipt revision mismatch',
        409,
      );
    return this.gate.receipt(a, command, b);
  }
}
