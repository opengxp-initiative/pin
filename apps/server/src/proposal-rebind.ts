import { z } from 'zod';
import { Context } from './context.ts';
import { requireValue, type RecordData } from './store.ts';
import { ProposalCreation } from './proposal-create.ts';
import { uploadBody } from './body-limits.ts';

// What happens to an approved draft whose folder grant was replaced (sign-out, restart, expiry).
//
// Rebind: same folder identity, so the reviewed destination is unchanged. The device that prepared the
// draft proves it by presenting a grant with the same folder fingerprint as the one the draft was bound
// to. No re-approval: the reviewer approved exact bytes for a destination path inside that folder, and
// the destination digest is still re-checked natively and by the server at write time.
// Revise: different (or unproven) folder, so the same content goes to review again as a new proposal.
export class ProposalRevisions {
  constructor(
    private c: Context,
    private creation: ProposalCreation,
  ) {}

  routes() {
    const c = this.c;
    c.app.post('/api/v1/proposals/:id/rebind', req => this.rebind(req));
    c.app.post('/api/v1/proposals/:id/revise', uploadBody, async req => {
      const { actor, run, proposal } = await c.proposal(req, 'proposals:write');
      return this.revise(actor, run, proposal, c.body(req));
    });
  }

  private async rebind(req: any) {
    const c = this.c;
    const actor = await c.auth.actor(req, 'commands:execute');
    const { grantId } = z.object({ grantId: z.string().min(1).max(100) }).parse(c.body(req));
    const found = await c.store.get('proposal', c.params(req).id, actor);
    requireValue(found && found.workspace === actor.workspace && found.kind === 'document', 'Proposal not found', 404);
    requireValue(
      actor.credentialKind === 'device' && actor.deviceId === found.deviceId && found.actorId === actor.id,
      'Only the paired device that prepared this draft may re-bind it',
      403,
    );
    const next = await c.grant(actor, actor.deviceId!, grantId);
    return c.store.exclusive(async tx => {
      const current = (await c.store.get('proposal', found.id, actor, tx))!;
      requireValue(
        ['pending', 'approved'].includes(current.status),
        'Only a proposal that has not been written can be re-bound',
        409,
      );
      if (current.grantId === grantId) return current;
      const previous = await c.store.get('grant', current.grantId, actor, tx);
      requireValue(
        previous?.folderFingerprint && previous.folderFingerprint === next.folderFingerprint,
        'Folder changed since the draft was prepared; request a new review',
        409,
      );
      current.grantId = grantId;
      await c.store.put('proposal', current, actor, tx);
      await c.store.event(
        actor,
        'proposal.rebound',
        {
          proposalId: current.id,
          status: current.status,
          digest: current.digest,
          destination: current.destination,
          fromGrantId: previous.id,
          toGrantId: grantId,
          folderFingerprint: next.folderFingerprint,
        },
        current.runId,
        tx,
      );
      return current;
    });
  }

  private async revise(actor: RecordData, run: RecordData, proposal: RecordData, body: RecordData) {
    requireValue(proposal.kind === 'document' && proposal.actorId === actor.id, 'Only the author may revise', 403);
    const b = z
      .object({
        deviceId: z.string().min(1).max(100),
        grantId: z.string().min(1).max(100),
        destinationDigest: z.string().nullable().default(null),
        destinationContent: z.string().nullish(),
      })
      .parse(body);
    return this.creation.create(
      actor as any,
      run,
      {
        kind: 'document',
        content: proposal.content,
        destination: proposal.destination,
        format: proposal.format,
        sourceIds: proposal.sourceIds,
        ...b,
      },
      proposal,
    );
  }
}
