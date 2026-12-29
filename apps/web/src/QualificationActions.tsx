import { useState } from 'react';
import { Reauth } from './Reauth';
import { purposes } from '@pin/core';
import type { FreshProof } from '@pin/core';
import type { PinApi } from './api';
import type { WorkspaceState } from './useWorkspace';
import { validWaiverReason } from './qualificationWaiver';

export interface Candidate {
  route: string;
  version: number;
  revisionId: string;
  status: string;
  configDigest: string;
  awaiting: { testsetId: string; missing: string }[];
}

interface RunProps {
  api: PinApi;
  state: WorkspaceState;
  usecaseId: string;
  usecaseVersion: number;
  candidate: Candidate;
  onDone: () => Promise<void>;
}

/** Starts a run of every frozen test set of one use-case version against one exact route revision. */
export function QualificationRunForm({ api, state, usecaseId, usecaseVersion, candidate, onDone }: RunProps) {
  const [reason, setReason] = useState('');
  const [proof, setProof] = useState<FreshProof>();
  async function start(event: React.FormEvent) {
    event.preventDefault();
    await state.action(async () => {
      await api.post(`/usecases/${usecaseId}/qualification/runs`, {
        version: usecaseVersion,
        route: candidate.route,
        routeVersion: candidate.version,
        reason,
        proof,
      });
      setReason('');
      await onDone();
    }, 'Qualification run started. Each case passes privacy screening, budget admission and the Trail.');
    setProof(undefined);
  }
  return (
    <form className="admin-form" onSubmit={start}>
      <span className="eyebrow">
        Run test sets of v{usecaseVersion} on {candidate.route} v{candidate.version} ({candidate.status})
      </span>
      <label>
        Reason
        <input value={reason} onChange={e => setReason(e.target.value)} minLength={3} required />
      </label>
      <Reauth
        api={api}
        purpose={purposes.qualificationRun(usecaseId, candidate.revisionId)}
        proof={proof}
        onProof={setProof}
      />
      <button className="primary" disabled={state.busy || reason.length < 3 || !proof}>
        Run frozen test sets
      </button>
    </form>
  );
}

/** Records "results reviewed" by a second person; only reviewed passing results unlock approval. */
export function ResultReviewForm({
  api,
  state,
  resultId,
  onDone,
}: {
  api: PinApi;
  state: WorkspaceState;
  resultId: string;
  onDone: () => Promise<void>;
}) {
  const [reason, setReason] = useState('');
  const [proof, setProof] = useState<FreshProof>();
  async function review(event: React.FormEvent) {
    event.preventDefault();
    await state.action(async () => {
      await api.post(`/qualification-results/${resultId}/review`, { reason, proof });
      setReason('');
      await onDone();
    }, 'Review recorded with the meaning “results reviewed”.');
    setProof(undefined);
  }
  return (
    <form className="admin-form" onSubmit={review}>
      <span className="eyebrow">Second-person review</span>
      <label>
        What you checked
        <input value={reason} onChange={e => setReason(e.target.value)} minLength={3} required />
      </label>
      <Reauth api={api} purpose={purposes.qualificationReview(resultId)} proof={proof} onProof={setProof} />
      <button className="secondary" disabled={state.busy || reason.length < 3 || !proof}>
        Record results reviewed
      </button>
    </form>
  );
}

interface WaiverProps {
  api: PinApi;
  state: WorkspaceState;
  usecaseId: string;
  usecaseVersion: number;
  candidate: Candidate;
  testsetId: string;
  testsetName: string;
  onDone: () => Promise<void>;
}

/** A person with the QA duty records that one test set need not have a reviewed passing result, with a reason. */
export function WaiverForm({
  api,
  state,
  usecaseId,
  usecaseVersion,
  candidate,
  testsetId,
  testsetName,
  onDone,
}: WaiverProps) {
  const [reason, setReason] = useState('');
  const [proof, setProof] = useState<FreshProof>();
  async function waive(event: React.FormEvent) {
    event.preventDefault();
    await state.action(async () => {
      await api.post(`/usecases/${usecaseId}/qualification/waivers`, {
        usecaseVersion,
        revisionId: candidate.revisionId,
        testsetId,
        reason,
        proof,
      });
      setReason('');
      await onDone();
    }, 'Waiver recorded. It is shown in the qualification pack and in the Trail.');
    setProof(undefined);
  }
  return (
    <form className="admin-form waiver-form" onSubmit={waive}>
      <span className="eyebrow">
        Waive {testsetName} on {candidate.route} v{candidate.version}
      </span>
      <p className="callout">
        This replaces the reviewed passing result for this test set and configuration only. It is a protected record,
        appears first in the qualification pack, and is not a test result.
      </p>
      <label>
        Why testing and review are not needed here
        <input value={reason} onChange={e => setReason(e.target.value)} minLength={10} required />
      </label>
      <Reauth
        api={api}
        purpose={purposes.qualificationWaiver(usecaseId, candidate.revisionId, testsetId)}
        proof={proof}
        onProof={setProof}
      />
      <button className="secondary" disabled={state.busy || !validWaiverReason(reason) || !proof}>
        Record waiver
      </button>
    </form>
  );
}
