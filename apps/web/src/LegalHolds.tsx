import { useEffect, useState } from 'react';
import { confirmHint } from './console/needs';
import { message, type PinApi } from './api';
import type { WorkspaceState } from './useWorkspace';
import { Status } from './ui';
import { Reauth } from './Reauth';
import { purposes } from '@pin/core';
import type { FreshProof } from '@pin/core';

interface Hold {
  id: string;
  scope: { type: string; id?: string };
  reason: string;
  active: boolean;
  setBy: string;
  setAt: string;
  liftedBy?: string;
  liftedAt?: string;
}
const scopeLabel = (scope: Hold['scope']) =>
  scope.type === 'workspace' ? 'Whole workspace' : `${scope.type} ${scope.id}`;

// Holds pause deletion for their scope. Everyone with access sees metadata only; only the legal role may change them.
export function LegalHolds({ api, state }: { api: PinApi; state: WorkspaceState }) {
  const canChange = !!state.profile?.actor.roles?.includes('legal');
  const [holds, setHolds] = useState<Hold[]>([]);
  const [type, setType] = useState('workspace');
  const [target, setTarget] = useState('');
  const [reason, setReason] = useState('');
  const [proof, setProof] = useState<FreshProof>();
  // The hold chosen for lifting: a confirmation is for that one hold, not for setting a new one.
  const [lifting, setLifting] = useState('');
  const active = holds.filter(hold => hold.active);
  useEffect(() => {
    void refresh();
  }, [api]);
  async function refresh() {
    try {
      setHolds(await api.get<Hold[]>('/legal-holds'));
    } catch (error) {
      state.setError(message(error));
    }
  }
  async function create(event: React.FormEvent) {
    event.preventDefault();
    await state.action(async () => {
      await api.post('/legal-holds', {
        scope: type === 'workspace' ? { type } : { type, id: target },
        reason,
        proof,
      });
      setTarget('');
      setReason('');
      await refresh();
    }, 'Legal hold set. Deletion is paused for its scope and the hold is recorded in the Trail.');
    setProof(undefined);
  }
  async function lift(hold: Hold) {
    await state.action(async () => {
      await api.delete(`/legal-holds/${hold.id}`, { reason, proof });
      setReason('');
      setLifting('');
      await refresh();
    }, 'Legal hold lifted and recorded in the Trail.');
    setProof(undefined);
  }
  const credentials = canChange && (
    <>
      <label>
        Reason
        <input value={reason} onChange={e => setReason(e.target.value)} minLength={3} required />
      </label>
      <Reauth
        api={api}
        purpose={lifting ? purposes.legalHoldLift(lifting) : purposes.legalHoldSet()}
        proof={proof}
        onProof={setProof}
      />
    </>
  );
  return (
    <form className="section admin-form" onSubmit={create}>
      <div className="section-heading">
        <h3>Legal holds</h3>
        <span className="caption">{active.length} active</span>
      </div>
      {holds.length === 0 && (
        <p className="caption">No legal holds are set. Set one below when records must be kept for a legal matter.</p>
      )}
      <ul>
        {holds.map(hold => (
          <li key={hold.id}>
            <Status value={hold.active ? 'active' : 'lifted'} /> {scopeLabel(hold.scope)} · set by {hold.setBy} ·{' '}
            {hold.reason}
            {hold.active && canChange && (
              <>
                {' '}
                <button
                  type="button"
                  className="secondary"
                  disabled={lifting === hold.id && (state.busy || reason.trim().length < 3 || !proof)}
                  onClick={() => (lifting === hold.id ? void lift(hold) : setLifting(hold.id))}
                >
                  {lifting === hold.id ? 'Confirm lift' : 'Lift…'}
                </button>
              </>
            )}
          </li>
        ))}
      </ul>
      {canChange ? (
        <>
          <div className="form-grid">
            <label>
              Scope
              <select value={type} onChange={e => setType(e.target.value)}>
                <option value="workspace">Whole workspace</option>
                <option value="user">One user</option>
                <option value="conversation">One conversation</option>
              </select>
            </label>
            {type !== 'workspace' && (
              <label>
                {type === 'user' ? 'User ID' : 'Conversation ID'}
                <input value={target} onChange={e => setTarget(e.target.value)} required />
              </label>
            )}
          </div>
          {credentials}
          <button className="primary" disabled={state.busy || !!lifting || reason.trim().length < 3 || !proof}>
            Set legal hold
          </button>
          {confirmHint(reason, proof) && <span className="caption">{confirmHint(reason, proof)}</span>}
          {lifting && (
            <button type="button" className="text-button" onClick={() => setLifting('')}>
              Cancel lift
            </button>
          )}
          <p className="caption">
            Enter a reason and confirm it is you, then set a hold, or choose Lift on one in the list.
          </p>
        </>
      ) : (
        <p className="caption">Only the legal role can set or lift holds. This list shows metadata, never content.</p>
      )}
    </form>
  );
}
