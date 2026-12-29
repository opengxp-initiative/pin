import { useState } from 'react';
import { Reauth } from '../Reauth';
import { purposes } from '@pin/core';
import type { FreshProof } from '@pin/core';
import { Section } from '../layout';
import type { PinApi } from '../api';
import type { WorkspaceState } from '../useWorkspace';
import { canRevise, canWithdraw, draftStatus } from './draft';
import type { AgentEntry } from './types';

interface Props {
  api: PinApi;
  state: WorkspaceState;
  drafts: AgentEntry[];
  refresh: () => Promise<void>;
  onRevise: (entry: AgentEntry) => void;
}

/** The caller's own proposals with where each stands. Approval is someone else's decision. */
export function MyDrafts({ api, state, drafts, refresh, onRevise }: Props) {
  return (
    <Section eyebrow="Proposed by you" title="My drafts">
      {drafts.length ? (
        <ul className="draft-list">
          {drafts.map(entry => (
            <Draft key={entry.id} {...{ api, state, entry, refresh, onRevise }} />
          ))}
        </ul>
      ) : (
        <p className="caption">Agents you propose appear here with their status until a reviewer decides.</p>
      )}
    </Section>
  );
}

function Draft({ api, state, entry, refresh, onRevise }: Omit<Props, 'drafts'> & { entry: AgentEntry }) {
  const status = draftStatus(entry.status)!;
  const [withdrawing, setWithdrawing] = useState(false);
  return (
    <li className="draft-row">
      <div className="draft-main">
        <strong>{entry.name}</strong>
        <span className={`status draft-${status.key}`}>{status.label}</span>
        <span className="caption">v{entry.version}</span>
        <span className="draft-actions">
          {canRevise(entry.status) && (
            <button className="text-button" onClick={() => onRevise(entry)}>
              Revise
            </button>
          )}
          {canWithdraw(entry.status) && !withdrawing && (
            <button className="text-button" onClick={() => setWithdrawing(true)}>
              Withdraw
            </button>
          )}
        </span>
      </div>
      <p className="agent-description">{entry.description}</p>
      {entry.status === 'rejected' && (
        <p className="draft-feedback">Reviewer note: {entry.decisionReason || 'No reason recorded.'}</p>
      )}
      {withdrawing && <Withdraw {...{ api, state, entry, refresh }} onCancel={() => setWithdrawing(false)} />}
    </li>
  );
}

function Withdraw({
  api,
  state,
  entry,
  refresh,
  onCancel,
}: Pick<Props, 'api' | 'state' | 'refresh'> & { entry: AgentEntry; onCancel: () => void }) {
  const [reason, setReason] = useState('');
  const [proof, setProof] = useState<FreshProof>();
  async function withdraw(event: React.FormEvent) {
    event.preventDefault();
    await state.action(async () => {
      await api.post(`/agents/${entry.id}/decision`, {
        decision: 'withdraw',
        expectedVersion: entry.version,
        reason,
        proof,
      });
      await refresh();
    }, 'Proposal withdrawn.');
    setProof(undefined);
    onCancel();
  }
  return (
    <form className="draft-withdraw" onSubmit={withdraw}>
      <input placeholder="Reason" value={reason} onChange={e => setReason(e.target.value)} aria-label="Reason" />
      <Reauth api={api} purpose={purposes.agentDecide(entry.id, entry.version)} proof={proof} onProof={setProof} />
      <button className="secondary small" disabled={state.busy || reason.trim().length < 3 || !proof}>
        Withdraw proposal
      </button>
      <button type="button" className="text-button" onClick={onCancel}>
        Keep
      </button>
    </form>
  );
}
