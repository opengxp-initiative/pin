import { useMemo, useState } from 'react';
import { Reauth } from './Reauth';
import { purposes } from '@pin/core';
import type { FreshProof } from '@pin/core';
import type { PinApi } from './api';
import type { WorkspaceState } from './useWorkspace';
import './console/policy/policy.css';
import { Status } from './ui';
import type { Testset } from './GovernanceAdmin';
import { UsecaseRevision } from './UsecaseRevision';
import { UsecaseQualification } from './UsecaseQualification';
import { canDecide, type Usecase } from './usecase';

interface Props {
  api: PinApi;
  state: WorkspaceState;
  usecases: Usecase[];
  refresh: () => Promise<void>;
}

export function UsecaseRegister({
  api,
  state,
  usecases,
  refresh,
  canRevise,
  testsets = [],
}: Props & { canRevise: boolean; testsets?: Testset[] }) {
  // Revisions and the qualification view belong to the newest version of each use case.
  const latest = (usecase: Usecase) =>
    usecases.every(other => other.id !== usecase.id || other.version <= usecase.version);
  const [status, setStatus] = useState('all');
  const [query, setQuery] = useState('');
  const shown = useMemo(
    () =>
      usecases.filter(
        usecase =>
          (status === 'all' || usecase.status === status) &&
          usecase.name.toLowerCase().includes(query.trim().toLowerCase()),
      ),
    [usecases, status, query],
  );
  const statuses = Array.from(new Set(usecases.map(usecase => usecase.status)));
  return (
    <>
      {usecases.length > 0 && (
        <div className="register-filter">
          <input
            type="search"
            aria-label="Search use cases by name"
            placeholder="Search by name"
            value={query}
            onChange={e => setQuery(e.target.value)}
          />
          <select aria-label="Filter by status" value={status} onChange={e => setStatus(e.target.value)}>
            <option value="all">All statuses</option>
            {statuses.map(item => (
              <option key={item} value={item}>
                {item.replaceAll('_', ' ')}
              </option>
            ))}
          </select>
        </div>
      )}
      {!usecases.length && (
        <p className="caption">No use cases yet. Choose “Propose a use case” to register the first one.</p>
      )}
      {usecases.length > 0 && !shown.length && (
        <p className="caption">No use case matches. Clear the search or filter.</p>
      )}
      {shown.map(usecase => (
        <details className="usecase-row" key={`${usecase.id}:${usecase.version}`}>
          <summary>
            <strong>{usecase.name}</strong>
            <span className="caption">v{usecase.version}</span>
            <Status value={usecase.status} />
          </summary>
          <dl className="binding">
            <div>
              <dt>Classification</dt>
              <dd>{usecase.classification}</dd>
            </div>
            <div>
              <dt>Assigned reviewers</dt>
              <dd>{usecase.reviewers.join(', ')}</dd>
            </div>
            <div>
              <dt>Record retention</dt>
              <dd>
                {usecase.retentionDays
                  ? `${usecase.retentionDays} days`
                  : 'Not set (approval needs a retention period)'}
              </dd>
            </div>
            <div>
              <dt>Proposed by</dt>
              <dd>{usecase.proposedBy}</dd>
            </div>
            {usecase.decidedBy && (
              <div>
                <dt>Decided by</dt>
                <dd>{usecase.decidedBy}</dd>
              </div>
            )}
          </dl>
          <p>{usecase.rationale}</p>
          {usecase.annex22 && <Annex22Summary annex22={usecase.annex22} />}
          {usecase.decisionReason && <p className="caption">Decision reason: {usecase.decisionReason}</p>}
          <p className="caption mono">{usecase.id}</p>
          {canDecide(state, usecase) && <UsecaseDecision api={api} state={state} usecase={usecase} refresh={refresh} />}
          {latest(usecase) && usecase.classification === 'controlled-assistance' && (
            <UsecaseQualification api={api} state={state} usecaseId={usecase.id} />
          )}
          {canRevise && latest(usecase) && usecase.status !== 'rejected' && (
            <UsecaseRevision api={api} state={state} usecase={usecase} testsets={testsets} refresh={refresh} />
          )}
        </details>
      ))}
    </>
  );
}

function Annex22Summary({ annex22 }: { annex22: Record<string, any> }) {
  const configuration = annex22.configuration;
  return (
    <dl className="binding">
      <div>
        <dt>Intended use</dt>
        <dd>{annex22.intendedUse ?? 'Not yet recorded'}</dd>
      </div>
      <div>
        <dt>GMP criticality</dt>
        <dd>{annex22.gmpCriticality ?? 'Not yet recorded'}</dd>
      </div>
      <div>
        <dt>Qualified configuration</dt>
        <dd>
          {configuration
            ? `${configuration.routes.join(', ')} · ${configuration.mode} · ${configuration.preset}`
            : 'Not yet recorded'}
        </dd>
      </div>
      <div>
        <dt>Acceptance criteria</dt>
        <dd>
          {(annex22.acceptanceCriteria ?? []).map((c: any) => `${c.metric} ${c.threshold}`).join(', ') ||
            'Not yet recorded'}
        </dd>
      </div>
      <div>
        <dt>Human review</dt>
        <dd>
          {annex22.humanReview ? `${annex22.humanReview.role}: ${annex22.humanReview.checks}` : 'Not yet recorded'}
        </dd>
      </div>
    </dl>
  );
}

export function UsecaseDecision({ api, state, usecase, refresh }: Omit<Props, 'usecases'> & { usecase: Usecase }) {
  const [reason, setReason] = useState('');
  const [proof, setProof] = useState<FreshProof>();
  async function decide(decision: 'approve' | 'reject') {
    await state.action(
      async () => {
        await api.post(`/usecases/${usecase.id}/decision`, {
          decision,
          expectedVersion: usecase.version,
          reason,
          proof,
        });
        await refresh();
        setReason('');
      },
      decision === 'approve' ? 'Use-case version approved.' : 'Use-case version rejected.',
    );
    setProof(undefined);
  }
  return (
    <form className="admin-form" onSubmit={event => event.preventDefault()}>
      <span className="eyebrow">Independent decision</span>
      <label>
        Decision reason
        <input value={reason} onChange={e => setReason(e.target.value)} minLength={3} required />
      </label>
      <Reauth
        api={api}
        purpose={purposes.usecaseDecide(usecase.id, usecase.version)}
        proof={proof}
        onProof={setProof}
      />
      <div className="button-row">
        <button
          type="button"
          className="primary"
          disabled={state.busy || reason.length < 3 || !proof}
          onClick={() => void decide('approve')}
        >
          Approve version
        </button>
        <button
          type="button"
          className="secondary"
          disabled={state.busy || reason.length < 3 || !proof}
          onClick={() => void decide('reject')}
        >
          Reject version
        </button>
      </div>
    </form>
  );
}
