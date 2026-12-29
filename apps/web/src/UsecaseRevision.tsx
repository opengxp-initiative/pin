import { useState } from 'react';
import { Reauth } from './Reauth';
import { purposes } from '@pin/core';
import type { FreshProof } from '@pin/core';
import type { PinApi } from './api';
import type { WorkspaceState } from './useWorkspace';
import type { Testset } from './GovernanceAdmin';
import { splitIds, type Usecase } from './usecase';
import { Annex22Fields } from './Annex22Fields';
import { annex22Payload, draftFrom } from './annex22-draft';

interface Props {
  api: PinApi;
  state: WorkspaceState;
  usecase: Usecase;
  testsets: Testset[];
  refresh: () => Promise<void>;
}

/** Proposes the next version. The approved version stays in force until a second person approves this one. */
export function UsecaseRevision({ api, state, usecase, testsets, refresh }: Props) {
  const [rationale, setRationale] = useState(usecase.rationale);
  const [reviewers, setReviewers] = useState(usecase.reviewers.join(', '));
  const [retention, setRetention] = useState(String(usecase.retentionDays ?? ''));
  const [annex22, setAnnex22] = useState(draftFrom(usecase.annex22));
  const [reason, setReason] = useState('');
  const [proof, setProof] = useState<FreshProof>();
  const controlled = usecase.classification === 'controlled-assistance';
  async function submit(event: React.FormEvent) {
    event.preventDefault();
    await state.action(async () => {
      await api.post(`/usecases/${usecase.id}/revisions`, {
        rationale,
        reviewers: splitIds(reviewers),
        ...(retention && { retentionDays: Number(retention) }),
        ...(controlled && { annex22: annex22Payload(annex22) }),
        reason,
        proof,
      });
      await refresh();
      setReason('');
    }, 'New version proposed. The approved version stays in force until a second person approves it.');
    setProof(undefined);
  }
  return (
    <form className="admin-form" onSubmit={submit}>
      <span className="eyebrow">Propose a revision</span>
      <label>
        Rationale
        <textarea
          value={rationale}
          onChange={e => setRationale(e.target.value)}
          rows={2}
          minLength={10}
          maxLength={2000}
          required
        />
      </label>
      <label>
        Reviewer user IDs
        <input value={reviewers} onChange={e => setReviewers(e.target.value)} required />
      </label>
      <label>
        Retention period for its controlled records (days)
        <input type="number" min="1" max="36500" value={retention} onChange={e => setRetention(e.target.value)} />
      </label>
      {controlled && (
        <Annex22Fields
          value={annex22}
          onChange={setAnnex22}
          testsets={testsets.filter(set => set.usecaseId === usecase.id)}
        />
      )}
      <label>
        Change reason
        <input value={reason} onChange={e => setReason(e.target.value)} minLength={3} required />
      </label>
      <Reauth api={api} purpose={purposes.usecaseRevise(usecase.id)} proof={proof} onProof={setProof} />
      <button className="secondary" disabled={state.busy || !proof}>
        Propose new version
      </button>
    </form>
  );
}
