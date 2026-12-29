import { z } from 'zod';
import { Context } from './context.ts';
import { id, digest, requireValue, type RecordData, type Actor, type Db } from './store.ts';
import { requireFixtureAccess } from './fixture.ts';
import { draftBytes, extract } from './documents.ts';
import { originOf, watermarkMarkdown } from './watermark.ts';

const proposalBody = z.object({
  kind: z.enum(['document', 'fixture']),
  content: z.string().min(1).max(200000),
  destination: z.string().min(1).max(300),
  format: z.enum(['md', 'docx']).optional(),
  sourceIds: z.array(z.string()).max(30).default([]),
  destinationDigest: z.string().nullable().default(null),
  deviceId: z.string().optional(),
  grantId: z.string().optional(),
  // The native snapshot reports a new (absent) destination as null.
  destinationContent: z
    .string()
    .max(14 * 1024 * 1024)
    .nullish(),
});
type ProposalBody = z.infer<typeof proposalBody>;

// Validates a draft against policy, grants and sources, stages its bytes and records the proposal.
export class ProposalCreation {
  constructor(private c: Context) {}

  async create(actor: Actor, run: RecordData, body: RecordData, revising?: RecordData) {
    const b = proposalBody.parse(body);
    const policy = await this.c.auth.authorize(actor, run, b.kind === 'document' ? 'documents.write' : 'apps.write');
    requireValue(
      policy.destinations.includes(b.kind === 'document' ? 'granted-folder' : 'fixture'),
      'Destination forbidden',
      403,
    );
    const folderLabel = await this.checkDestination(actor, b);
    const sources = await this.loadSources(actor, run, b, !!revising);
    const { destinationText, destinationArtifactDigest } = await this.retainDestination(b);
    // Watermark before staging: the digest, the Trail and the approval all bind the marked bytes.
    if (b.kind === 'document' && (b.format ?? 'md') === 'md') b.content = watermarkMarkdown(b.content, originOf(run));
    const raw =
      b.kind === 'document' ? await draftBytes(b.content, b.format ?? 'md', originOf(run)) : Buffer.from(b.content);
    const hash = await this.c.artifacts.save(raw);
    const proposal = {
      ...b,
      format: b.kind === 'document' ? (b.format ?? 'md') : undefined,
      destinationContent: undefined,
      destinationText,
      destinationArtifactDigest,
      id: id(),
      runId: run.id,
      workspace: actor.workspace,
      actorId: actor.id,
      digest: hash,
      sourceDigests: sources.map(s => s.digest),
      sourcePaths: sources.map(s => s.relativePath ?? null),
      policyVersion: policy.version,
      status: 'pending',
      createdAt: new Date().toISOString(),
      folderLabel,
      revisionOf: revising?.id,
    };
    // Revising takes the global lock so the old proposal cannot start executing meanwhile.
    const work = revising ? this.c.store.exclusive.bind(this.c.store) : this.c.store.transaction.bind(this.c.store);
    await work(async tx => {
      if (revising) await this.supersede(actor, revising, proposal.id, tx);
      await this.c.store.put('proposal', proposal, actor, tx);
      await this.c.store.event(actor, 'proposal.created', proposal, run.id, tx);
    });
    return proposal;
  }

  private async supersede(actor: Actor, old: RecordData, successorId: string, tx: Db) {
    const current = (await this.c.store.get('proposal', old.id, actor, tx))!;
    requireValue(
      ['pending', 'approved'].includes(current.status),
      'Only a proposal that has not been written can be replaced by a new revision',
      409,
    );
    current.status = 'superseded';
    current.supersededBy = successorId;
    await this.c.store.put('proposal', current, actor, tx);
    await this.c.store.event(
      actor,
      'proposal.superseded',
      { proposalId: current.id, successorId, digest: current.digest, destination: current.destination },
      current.runId,
      tx,
    );
  }

  // Returns the label of the bound folder, which the UI names when the folder must be opened again.
  private async checkDestination(actor: Actor, b: ProposalBody) {
    let folderLabel: string | undefined;
    if (b.kind === 'document') {
      requireValue(
        !b.destination.startsWith('/') && !b.destination.split(/[\\/]/).some(s => s === '..' || s === '.' || s === ''),
        'Destination must be a safe relative path',
      );
      requireValue(b.destination.endsWith('.' + (b.format ?? 'md')), 'Destination extension must match draft format');
      if (b.deviceId || b.grantId) {
        requireValue(b.deviceId && b.grantId, 'Incomplete grant');
        folderLabel = (await this.c.grant(actor, b.deviceId, b.grantId)).label;
      }
    }
    if (b.kind === 'fixture') {
      requireFixtureAccess(actor);
      requireValue(/^SYN-\d{3}$/.test(b.destination), 'Only synthetic fixture records are allowed');
    }
    return folderLabel;
  }

  // A revision may move to another grant or device: sources stay run-bound and the Mac re-verifies their digests.
  private async loadSources(actor: Actor, run: RecordData, b: ProposalBody, revising: boolean) {
    const sources = [];
    for (const sourceId of b.sourceIds) {
      const source = await this.c.store.get('source', sourceId, actor);
      requireValue(
        source && source.runId === run.id && source.workspace === actor.workspace,
        'Source outside run',
        403,
      );
      if (b.deviceId && !revising)
        requireValue(source.deviceId === b.deviceId && source.grantId === b.grantId, 'Source grant mismatch', 403);
      sources.push(source);
    }
    return sources;
  }

  // An existing destination file is retained so the review can show a diff.
  private async retainDestination(b: ProposalBody) {
    let destinationText = '',
      destinationArtifactDigest: string | null = null;
    if (b.kind === 'document' && b.destinationDigest) {
      requireValue(b.destinationContent, 'Existing destination requires retained snapshot');
      const before = Buffer.from(b.destinationContent, 'base64');
      requireValue(digest(before) === b.destinationDigest, 'Destination snapshot digest mismatch', 409);
      destinationArtifactDigest = await this.c.artifacts.save(before);
      destinationText = (await extract(b.destination, before, this.c.config.extraction)).text;
    }
    return { destinationText, destinationArtifactDigest };
  }
}
