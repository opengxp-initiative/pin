import { PageLead } from './layout';
import { Reauth } from './Reauth';
import { purposes } from '@pin/core';
import type { FreshProof } from '@pin/core';
import { useEffect, useMemo, useState } from 'react';
import { message, native, nativeAvailable, type PinApi, type Proposal } from './api';
import { UsecaseDecision } from './UsecaseRegister';
import { canDecide, type Usecase } from './usecase';
import type { WorkspaceState } from './useWorkspace';
import { citationReview } from './citation-review';
import { SourceInspection } from './SourceInspection';
import { DiffPreview, destinationText } from './DiffPreview';
import { Empty, Icon, Status } from './ui';
import { CommandRecovery } from './CommandRecovery';
import { offerFiles } from './files';
import { ProposalNextStep, useBinding } from './ProposalNextStep';
export function Review({ proposal, api, state }: { proposal: Proposal; api: PinApi; state: WorkspaceState }) {
  const [confirmed, setConfirmed] = useState(false);
  const [reason, setReason] = useState('');
  const [proof, setProof] = useState<FreshProof>();
  const approvalMeaning = 'I reviewed the exact content, sources, and destination';
  const { binding, markChanged } = useBinding(proposal, api, state);
  const owner = state.detail?.run.actorId === state.profile?.actor.id;
  const readableDiff = !proposal.destinationDigest || destinationText(proposal) !== undefined;
  const reviewer =
    ['reviewer', 'admin'].includes(state.profile?.actor.role || '') &&
    state.detail?.run.actorId !== state.profile?.actor.id;
  async function decide(decision: 'approve' | 'reject') {
    await state.action(
      () =>
        api.post(`/proposals/${proposal.id}/decision`, {
          decision,
          digest: proposal.digest,
          destination: proposal.destination,
          reason,
          proof,
          approvalMeaning,
        }),
      `${decision === 'approve' ? 'Approval' : 'Rejection'} recorded for this exact proposal.`,
    );
    setConfirmed(false);
    setProof(undefined);
  }
  async function writeReviewed() {
    if (proposal.kind !== 'document') return void (await api.post(`/proposals/${proposal.id}/execute`));
    if (!nativeAvailable) throw new Error('Execute this local document proposal from the paired Pin desktop.');
    await native('stage_draft', { proposalId: proposal.id });
    await native('write_reviewed', { proposalId: proposal.id });
  }
  const execute = () =>
    state.action(writeReviewed, 'Action dispatched. The retained command receipt shows its outcome.');
  async function downloadDraft() {
    await state.action(async () => {
      const result = await api.get<Proposal & { rawBase64: string }>(`/proposals/${proposal.id}`);
      const bytes = Uint8Array.from(atob(result.rawBase64), char => char.charCodeAt(0));
      const name = proposal.destination.split('/').at(-1) || 'pin-draft';
      return offerFiles([{ name, content: bytes, type: 'application/octet-stream' }]);
    }, 'Exact retained draft downloaded for review.');
  }
  return (
    <article className="proposal">
      <div className="section-heading">
        <div>
          <span className="eyebrow">Exact proposal review</span>
          <h3>{proposal.kind === 'document' ? 'Draft for review' : 'Application change'}</h3>
        </div>
        <Status value={proposal.status} />
      </div>
      <dl className="binding">
        <div>
          <dt>Destination</dt>
          <dd>{proposal.destination}</dd>
        </div>
        <div>
          <dt>SHA-256</dt>
          <dd className="digest">{proposal.digest}</dd>
        </div>
        <div>
          <dt>Source revisions</dt>
          <dd>{proposal.sourceIds.length} retained sources</dd>
        </div>
        <div>
          <dt>Current destination</dt>
          <dd className="digest">{proposal.destinationDigest || 'New destination'}</dd>
        </div>
      </dl>
      {proposal.kind === 'document' && <CitationNotice proposal={proposal} />}
      <SourceInspection key={proposal.id} proposal={proposal} api={api} state={state} />
      <DiffPreview proposal={proposal} />
      <details>
        <summary>Proposed content</summary>
        <pre className="draft-preview">{proposal.content}</pre>
      </details>
      {['approved', 'rejected', 'succeeded'].includes(proposal.status) && (
        <button
          className="secondary"
          disabled={state.busy}
          onClick={() =>
            void state.action(
              () => api.openRecord(`/proposals/${proposal.id}/signed-record`, `pin-decision-${proposal.id}.html`),
              'Signed record opened. Print it to PDF from the browser.',
            )
          }
        >
          View signed record
        </button>
      )}
      {['approved', 'rejected', 'succeeded'].includes(proposal.status) && (
        <button
          className="secondary"
          disabled={state.busy}
          onClick={() =>
            void state.action(
              () =>
                api.openRecord(`/proposals/${proposal.id}/signed-record?format=pdf`, `pin-decision-${proposal.id}.pdf`),
              'Signed record PDF opened.',
            )
          }
        >
          Signed record (PDF)
        </button>
      )}
      {proposal.kind === 'document' && (
        <button className="secondary" disabled={state.busy} onClick={() => void downloadDraft()}>
          Download exact draft
        </button>
      )}
      {proposal.kind === 'document' && binding.kind === 'ready' && (
        <button
          className="secondary"
          disabled={state.busy || !nativeAvailable}
          onClick={() =>
            void state.action(
              () => native('stage_draft', { proposalId: proposal.id }),
              'Exact draft staged on your computer for review.',
            )
          }
        >
          <Icon name="documents" size={16} /> Stage on This Computer
        </button>
      )}
      {proposal.status === 'pending' &&
        (reviewer ? (
          <div className="review-actions">
            <label>
              Review rationale
              <textarea
                rows={2}
                placeholder="What did you check? Record the basis for your decision."
                value={reason}
                onChange={e => setReason(e.target.value)}
              />
            </label>
            <Reauth
              api={api}
              purpose={purposes.gateDecide(proposal.id, proposal.digest)}
              proof={proof}
              onProof={setProof}
            />
            <label className="checkbox-line">
              <input type="checkbox" checked={confirmed} onChange={e => setConfirmed(e.target.checked)} /> I reviewed
              this content, destination and source revision binding.
            </label>
            <div className="button-row">
              <button
                className="primary"
                disabled={state.busy || !readableDiff || !confirmed || reason.trim().length < 3 || !proof}
                onClick={() => void decide('approve')}
              >
                Approve exact proposal
              </button>
              <button
                className="secondary"
                disabled={state.busy || reason.trim().length < 3 || !proof}
                onClick={() => void decide('reject')}
              >
                Reject
              </button>
            </div>
          </div>
        ) : (
          <p className="callout">
            A different reviewer or administrator must approve this exact proposal. Share its run ID:{' '}
            <code>{proposal.runId}</code>
          </p>
        ))}
      {proposal.status === 'approved' &&
        (proposal.kind === 'document' ? (
          owner ? (
            <ProposalNextStep
              proposal={proposal}
              binding={binding}
              markChanged={markChanged}
              state={state}
              api={api}
              execute={writeReviewed}
            />
          ) : (
            <p className="callout">Approved. The author writes it on the computer that prepared the draft.</p>
          )
        ) : (
          <div className="execute-row">
            <p>Approval is bound to this digest and destination. Authority is checked again before execution.</p>
            <button className="primary" disabled={state.busy} onClick={() => void execute()}>
              {state.busy ? 'Executing…' : 'Execute reviewed action'}
              <Icon name="arrow" size={17} />
            </button>
          </div>
        ))}
      <CommandRecovery proposal={proposal} api={api} state={state} retry={() => void execute()} />
      {proposal.status === 'succeeded' && (
        <p className="notice">
          <Icon name="check" size={16} /> Outcome recorded. Inspect Trail & evidence for the receipt.
        </p>
      )}
    </article>
  );
}
/** Reviewer landing page: use-case versions awaiting an independent decision. */
export function ReviewQueue({ api, state }: { api: PinApi; state: WorkspaceState }) {
  const [usecases, setUsecases] = useState<Usecase[]>([]);
  const refresh = async () => setUsecases(await api.get<Usecase[]>('/usecases'));
  useEffect(() => {
    void refresh().catch(error => state.setError(message(error)));
  }, [api]);
  const awaiting = usecases.filter(item => canDecide(state, item));
  return (
    <section>
      <PageLead>A use case needs an independent decision before anyone can start controlled work with it.</PageLead>
      {awaiting.length ? (
        awaiting.map(item => (
          <section className="section" key={`${item.id}:${item.version}`}>
            <div className="section-heading">
              <div>
                <span className="eyebrow">Use case awaiting your decision</span>
                <h3>
                  {item.name} v{item.version}
                </h3>
              </div>
            </div>
            <p className="caption">{item.rationale}</p>
            <UsecaseDecision api={api} state={state} usecase={item} refresh={refresh} />
          </section>
        ))
      ) : (
        <Empty icon="check" title="Nothing awaits your decision">
          Proposals for exact document and application changes are reviewed from their run in Documents and Apps.
        </Empty>
      )}
    </section>
  );
}

function CitationNotice({ proposal }: { proposal: Proposal }) {
  const { uncited, unbound } = useMemo(() => citationReview(proposal), [proposal]);
  const lines = (numbers: number[]) =>
    numbers.slice(0, 8).join(', ') + (numbers.length > 8 ? ' and ' + (numbers.length - 8) + ' more' : '');
  return (
    <div role="note" className={uncited.length || unbound.length ? 'callout error' : 'callout'}>
      <strong>Check claims against the retained sources</strong>
      {unbound.length > 0 && <div>Invalid or unbound references on lines {lines(unbound)}.</div>}
      {uncited.length > 0 && <div>Text without a matching citation on lines {lines(uncited)}.</div>}
      <div>Pin checks source IDs and digests. Verify the passages and their meaning yourself.</div>
    </div>
  );
}
