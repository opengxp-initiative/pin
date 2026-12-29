import { useState } from 'react';
import type { PinApi } from '../api';
import type { WorkspaceState } from '../useWorkspace';
import { Section } from '../layout';
import { Reauth } from '../Reauth';
import { purposes, type FreshProof } from '@pin/core';
import { describeTiming, type ScheduleEntry } from './schedule-draft';
import './schedules.css';

interface Props {
  api: PinApi;
  state: WorkspaceState;
  entries: ScheduleEntry[];
  refresh: () => Promise<void>;
}

/** Reviewer queue: schedules proposed by someone else. The approver approves the timetable and cost, not future output. */
export function ScheduleDecisions({ api, state, entries, refresh }: Props) {
  const actor = state.profile?.actor;
  const waiting = entries.filter(entry => entry.status === 'proposed' && entry.proposedBy !== actor?.id);
  if (!waiting.length) return null;
  return (
    <Section
      eyebrow="Approval"
      title={
        <>
          Schedule decisions <span className="nav-dot" title={`${waiting.length} awaiting a decision`} />
        </>
      }
    >
      <p className="caption">
        You approve the timetable, the delegation period and the cost cap. Scheduled runs only draft and propose.
      </p>
      {waiting.map(entry => (
        <details className="usecase-row" key={entry.revisionId} open>
          <summary>
            <strong>{entry.agentName}</strong>
            <span className="caption">v{entry.version}</span>
          </summary>
          <dl className="binding">
            <div>
              <dt>Timetable</dt>
              <dd>{describeTiming(entry)}</dd>
            </div>
            <div>
              <dt>Agent version</dt>
              <dd>v{entry.agentVersion}</dd>
            </div>
            <div>
              <dt>Runs as</dt>
              <dd>
                {entry.proposedBy} for {entry.delegationDays} days
              </dd>
            </div>
            <div>
              <dt>Cost cap per run</dt>
              <dd>
                {entry.capUsdPerFiring > 0 ? `USD ${entry.capUsdPerFiring.toFixed(2)}` : 'None (private models only)'}
              </dd>
            </div>
            <div>
              <dt>Input</dt>
              <dd className="mono">{entry.input}</dd>
            </div>
            <div>
              <dt>Reason</dt>
              <dd>{entry.reason}</dd>
            </div>
          </dl>
          <Decision {...{ api, state, entry, refresh }} />
        </details>
      ))}
    </Section>
  );
}

function Decision({ api, state, entry, refresh }: Omit<Props, 'entries'> & { entry: ScheduleEntry }) {
  const [reason, setReason] = useState('');
  const [proof, setProof] = useState<FreshProof>();
  async function decide(decision: 'approve' | 'reject') {
    await state.action(
      async () => {
        await api.post(`/schedules/${entry.id}/decision`, {
          decision,
          expectedVersion: entry.version,
          reason,
          proof,
        });
        await refresh();
        setReason('');
      },
      decision === 'approve' ? 'Schedule approved.' : 'Schedule rejected.',
    );
    setProof(undefined);
  }
  const blocked = state.busy || reason.length < 3 || !proof;
  return (
    <form className="admin-form" onSubmit={event => event.preventDefault()}>
      <label>
        Decision reason
        <input value={reason} onChange={e => setReason(e.target.value)} minLength={3} required />
      </label>
      <Reauth api={api} purpose={purposes.scheduleDecide(entry.id, entry.version)} proof={proof} onProof={setProof} />
      <div className="button-row">
        <button type="button" className="primary" disabled={blocked} onClick={() => void decide('approve')}>
          Approve schedule
        </button>
        <button type="button" className="secondary" disabled={blocked} onClick={() => void decide('reject')}>
          Reject schedule
        </button>
      </div>
    </form>
  );
}
