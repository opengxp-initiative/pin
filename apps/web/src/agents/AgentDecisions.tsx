import { useState } from 'react';
import { Reauth } from '../Reauth';
import { purposes } from '@pin/core';
import type { FreshProof } from '@pin/core';
import { Section } from '../layout';
import { Status } from '../ui';
import { canDecide, memoryLabel, type AgentEntry, type AgentProps } from './types';

/** Admin view: every version, with decisions for proposed ones and retirement for the approved one. */
export function AgentDecisions({ api, state, refresh, entries }: AgentProps & { entries: AgentEntry[] }) {
  const pending = entries.filter(entry => entry.status === 'proposed').length;
  return (
    <Section
      eyebrow="Approval"
      title={<>Agent versions {pending > 0 && <span className="nav-dot" title={`${pending} awaiting a decision`} />}</>}
    >
      <p className="caption">
        A different person approves each version. Retiring an agent stops new and in-flight runs at dispatch.
      </p>
      {entries.map(entry => (
        <details className="usecase-row" key={entry.revisionId} open={entry.status === 'proposed'}>
          <summary>
            <strong>{entry.name}</strong>
            <span className="caption">v{entry.version}</span>
            <Status value={entry.status} />
          </summary>
          <dl className="binding">
            <div>
              <dt>Instructions</dt>
              <dd className="mono">{entry.instructions}</dd>
            </div>
            <div>
              <dt>Mode, tools, memory</dt>
              <dd>
                {entry.mode} · {entry.tools.join(', ') || 'no tools'} · {memoryLabel(entry.memory)}
              </dd>
            </div>
            <div>
              <dt>Proposed by</dt>
              <dd>{entry.proposedBy}</dd>
            </div>
          </dl>
          {entry.decisionReason && <p className="caption">Decision reason: {entry.decisionReason}</p>}
          {canDecide(state, entry) && <Decision api={api} state={state} entry={entry} refresh={refresh} />}
        </details>
      ))}
    </Section>
  );
}

function Decision({ api, state, entry, refresh }: AgentProps & { entry: AgentEntry }) {
  const [reason, setReason] = useState('');
  const [proof, setProof] = useState<FreshProof>();
  const retiring = entry.status === 'approved';
  async function decide(decision: 'approve' | 'reject' | 'retire') {
    await state.action(
      async () => {
        await api.post(`/agents/${entry.id}/decision`, { decision, expectedVersion: entry.version, reason, proof });
        await refresh();
        setReason('');
      },
      decision === 'approve'
        ? 'Agent version approved.'
        : decision === 'reject'
          ? 'Agent version rejected.'
          : 'Agent retired.',
    );
    setProof(undefined);
  }
  const blocked = state.busy || reason.length < 3 || !proof;
  return (
    <form className="admin-form" onSubmit={event => event.preventDefault()}>
      <span className="eyebrow">{retiring ? 'Retire this approved version' : 'Independent decision'}</span>
      <label>
        Decision reason
        <input value={reason} onChange={e => setReason(e.target.value)} minLength={3} required />
      </label>
      <Reauth api={api} purpose={purposes.agentDecide(entry.id, entry.version)} proof={proof} onProof={setProof} />
      <div className="button-row">
        {retiring ? (
          <button type="button" className="secondary" disabled={blocked} onClick={() => void decide('retire')}>
            Retire agent
          </button>
        ) : (
          <>
            <button type="button" className="primary" disabled={blocked} onClick={() => void decide('approve')}>
              Approve version
            </button>
            <button type="button" className="secondary" disabled={blocked} onClick={() => void decide('reject')}>
              Reject version
            </button>
          </>
        )}
      </div>
    </form>
  );
}
