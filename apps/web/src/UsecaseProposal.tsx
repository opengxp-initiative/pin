import { useState } from 'react';
import { purposes } from '@pin/core';
import type { FreshProof } from '@pin/core';
import type { PinApi } from './api';
import { Annex22Fields } from './Annex22Fields';
import { annex22Payload, draftFrom } from './annex22-draft';
import { Reauth } from './Reauth';
import { splitIds } from './usecase';
import type { WorkspaceState } from './useWorkspace';

interface Props {
  api: PinApi;
  state: WorkspaceState;
  refresh: () => Promise<void>;
  onClose: () => void;
}

/** The proposal form; it closes on cancel and after a successful proposal. */
export function UsecaseProposal({ api, state, refresh, onClose }: Props) {
  const [name, setName] = useState('');
  const [classification, setClassification] = useState('controlled-assistance');
  const [rationale, setRationale] = useState('');
  const [reviewers, setReviewers] = useState('reviewer');
  const [retention, setRetention] = useState('');
  const [reason, setReason] = useState('');
  const [proof, setProof] = useState<FreshProof>();
  const [annex22, setAnnex22] = useState(draftFrom());
  const lacking =
    name.trim().length < 3
      ? 'Enter a name of at least 3 characters.'
      : rationale.trim().length < 10
        ? 'Describe the intended use in at least 10 characters.'
        : reason.trim().length < 3
          ? 'Enter a reason for the proposal.'
          : !proof
            ? 'Confirm with your password or sign-in first.'
            : '';

  async function createUsecase(event: React.FormEvent) {
    event.preventDefault();
    let saved = false;
    await state.action(async () => {
      await api.post('/usecases', {
        name,
        classification,
        rationale,
        reviewers: splitIds(reviewers),
        ...(retention && { retentionDays: Number(retention) }),
        ...(classification === 'controlled-assistance' && { annex22: annex22Payload(annex22) }),
        reason,
        proof,
      });
      await refresh();
      saved = true;
    }, 'Use case proposed. Freeze its test sets, reference them in a revision, then qualify it.');
    setProof(undefined);
    if (saved) onClose();
  }
  return (
    <form className="section admin-form" onSubmit={createUsecase}>
      <h3>Propose a use case</h3>
      <div className="form-grid">
        <label>
          Name
          <input value={name} onChange={e => setName(e.target.value)} minLength={3} maxLength={100} required />
        </label>
        <label>
          Classification
          <select value={classification} onChange={e => setClassification(e.target.value)}>
            <option value="controlled-assistance">Controlled assistance</option>
            <option value="ordinary">Ordinary company work</option>
          </select>
        </label>
      </div>
      <label>
        Classification rationale
        <textarea
          value={rationale}
          onChange={e => setRationale(e.target.value)}
          rows={3}
          minLength={10}
          maxLength={2000}
          required
          placeholder="Define the intended task, permitted output and excluded critical decisions."
        />
      </label>
      <label>
        Reviewer user IDs
        <input value={reviewers} onChange={e => setReviewers(e.target.value)} required placeholder="reviewer" />
      </label>
      <label>
        Retention period for its controlled records (days)
        <input
          type="number"
          min="1"
          max="36500"
          value={retention}
          onChange={e => setRetention(e.target.value)}
          placeholder="Required before approval; set by the quality owner"
        />
      </label>
      {classification === 'controlled-assistance' && (
        <Annex22Fields value={annex22} onChange={setAnnex22} testsets={[]} />
      )}
      <label>
        Proposal reason
        <input value={reason} onChange={e => setReason(e.target.value)} minLength={3} required />
      </label>
      <Reauth api={api} purpose={purposes.usecasePropose()} proof={proof} onProof={setProof} />
      <div className="policy-save">
        <div className="button-row">
          <button className="primary" disabled={state.busy || !!lacking}>
            Propose use-case version
          </button>
          <button type="button" className="text-button" onClick={onClose}>
            Cancel
          </button>
        </div>
        {lacking && <span className="caption">{lacking}</span>}
      </div>
    </form>
  );
}
