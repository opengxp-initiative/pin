import { useEffect, useState } from 'react';
import { confirmHint } from './console/needs';
import { Reauth } from './Reauth';
import { purposes } from '@pin/core';
import type { FreshProof } from '@pin/core';
import { message, type PinApi } from './api';
import type { WorkspaceState } from './useWorkspace';
import { LegalHolds } from './LegalHolds';

interface Bounds {
  defaultDays: number;
  maxDays: number;
}
interface RetentionPolicy {
  version: number;
  chat: Bounds;
  agentRun: Bounds;
  telemetry: Bounds;
  backupDays: number;
}
const classes: { key: 'chat' | 'agentRun' | 'telemetry'; label: string; max: number; note: string }[] = [
  {
    key: 'chat',
    label: 'Ordinary chats',
    max: 730,
    note: 'Deleted after the last message. People may only shorten it.',
  },
  { key: 'agentRun', label: 'Agent run outputs', max: 730, note: 'Deleted after the run.' },
  { key: 'telemetry', label: 'Search and telemetry logs', max: 90, note: 'Operational logs without content.' },
];

// Retention per data class. Controlled records have no default here: each use case carries the period its quality
// owner sets, and approval is refused until it is set.
export function RetentionAdmin({ api, state }: { api: PinApi; state: WorkspaceState }) {
  const actor = state.profile?.actor;
  const canEdit = actor?.role === 'admin' || !!actor?.roles?.includes('privacy');
  const [policy, setPolicy] = useState<RetentionPolicy>();
  const [reason, setReason] = useState('');
  const [proof, setProof] = useState<FreshProof>();
  useEffect(() => {
    api.get<RetentionPolicy>('/retention/policy').then(setPolicy, error => state.setError(message(error)));
  }, [api]);

  function bound(key: 'chat' | 'agentRun' | 'telemetry', field: keyof Bounds, value: string) {
    if (policy) setPolicy({ ...policy, [key]: { ...policy[key], [field]: Number(value) } });
  }
  async function save(event: React.FormEvent) {
    event.preventDefault();
    if (!policy) return;
    const { version, chat, agentRun, telemetry, backupDays } = policy;
    await state.action(async () => {
      setPolicy(
        await api.put<RetentionPolicy>('/retention/policy', {
          version,
          chat,
          agentRun,
          telemetry,
          backupDays,
          reason,
          proof,
        }),
      );
      setReason('');
    }, 'Retention policy saved. The change and its reason are recorded in the Trail; the next sweep applies it.');
    setProof(undefined);
  }

  if (!policy) return <div className="skeleton" role="status" aria-label="Loading retention policy" />;
  return (
    <>
      <form className="section admin-form" onSubmit={save}>
        <div className="section-heading">
          <div>
            <span className="eyebrow">Privacy</span>
            <h3>Retention</h3>
          </div>
          <span className="caption">{policy.version ? `Version ${policy.version}` : 'Shipped defaults'}</span>
        </div>
        {classes.map(item => (
          <fieldset key={item.key}>
            <legend>{item.label}</legend>
            <div className="form-grid">
              <label>
                Default (days)
                <input
                  type="number"
                  min={7}
                  max={item.max}
                  disabled={!canEdit}
                  value={policy[item.key].defaultDays}
                  onChange={e => bound(item.key, 'defaultDays', e.target.value)}
                />
              </label>
              <label>
                Maximum (days, up to {item.max})
                <input
                  type="number"
                  min={7}
                  max={item.max}
                  disabled={!canEdit}
                  value={policy[item.key].maxDays}
                  onChange={e => bound(item.key, 'maxDays', e.target.value)}
                />
              </label>
            </div>
            <p className="caption">{item.note}</p>
          </fieldset>
        ))}
        <fieldset>
          <legend>Backups</legend>
          <label>
            Rolling window (days, at most 35)
            <input
              type="number"
              min={1}
              max={35}
              disabled={!canEdit}
              value={policy.backupDays}
              onChange={e => setPolicy({ ...policy, backupDays: Number(e.target.value) })}
            />
          </label>
          <p className="caption">Operations rolls backups on this window; it is documented here, not run by Pin.</p>
        </fieldset>
        <p className="callout">
          Controlled records have no default period. The quality owner sets one for each use case, and the use case
          cannot be approved without it. Users cannot shorten controlled records, and a legal hold overrides every
          period.
        </p>
        {canEdit ? (
          <>
            <label>
              Reason for this change
              <input value={reason} onChange={e => setReason(e.target.value)} minLength={3} required />
            </label>
            <Reauth api={api} purpose={purposes.retentionPolicy()} proof={proof} onProof={setProof} />
            <button className="primary" disabled={state.busy || reason.trim().length < 3 || !proof}>
              Save retention policy
            </button>
            {confirmHint(reason, proof) && <span className="caption">{confirmHint(reason, proof)}</span>}
          </>
        ) : (
          <p className="caption">Only an administrator or the privacy role can change retention.</p>
        )}
      </form>
      <LegalHolds api={api} state={state} />
    </>
  );
}
