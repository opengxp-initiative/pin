import { useState } from 'react';
import { confirmHint } from './console/needs';
import type { PinApi } from './api';
import type { WorkspaceState } from './useWorkspace';
import { Reauth } from './Reauth';
import { purposes } from '@pin/core';
import type { FreshProof } from '@pin/core';

export interface ReviewSettings {
  frequencyDays: number;
  authFailureThreshold: number;
  businessHours: { startHour: number; endHour: number; days: number[]; timeZone: string };
}
const weekdays = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

// The QA reviewer owns the review programme; an administrator cannot loosen it. Each change is signed and recorded.
export function AuditReviewSettings(props: {
  api: PinApi;
  state: WorkspaceState;
  settings: ReviewSettings;
  onSaved: () => Promise<void>;
}) {
  const [draft, setDraft] = useState(props.settings);
  const [reason, setReason] = useState('');
  const [proof, setProof] = useState<FreshProof>();
  const hours = draft.businessHours;
  const setHours = (patch: Partial<typeof hours>) => setDraft({ ...draft, businessHours: { ...hours, ...patch } });
  async function save(event: React.FormEvent) {
    event.preventDefault();
    await props.state.action(async () => {
      await props.api.put('/audit-reviews/settings', { ...draft, reason, proof });
      setReason('');
      await props.onSaved();
    }, 'Review settings saved and recorded in the Trail.');
    setProof(undefined);
  }
  return (
    <form onSubmit={save} className="admin-form">
      <h4>Review frequency and hours</h4>
      <div className="form-grid">
        <label>
          Review every (days)
          <input
            type="number"
            min={1}
            max={366}
            value={draft.frequencyDays}
            onChange={e => setDraft({ ...draft, frequencyDays: Number(e.target.value) })}
          />
        </label>
        <label>
          Failures that raise a flag
          <input
            type="number"
            min={2}
            max={100}
            value={draft.authFailureThreshold}
            onChange={e => setDraft({ ...draft, authFailureThreshold: Number(e.target.value) })}
          />
        </label>
        <label>
          Business hours start
          <input
            type="number"
            min={0}
            max={23}
            value={hours.startHour}
            onChange={e => setHours({ startHour: Number(e.target.value) })}
          />
        </label>
        <label>
          Business hours end
          <input
            type="number"
            min={1}
            max={24}
            value={hours.endHour}
            onChange={e => setHours({ endHour: Number(e.target.value) })}
          />
        </label>
        <label>
          Time zone
          <input value={hours.timeZone} onChange={e => setHours({ timeZone: e.target.value })} />
        </label>
      </div>
      <div className="check-options">
        {weekdays.map((name, index) => (
          <label key={name}>
            <input
              type="checkbox"
              checked={hours.days.includes(index + 1)}
              onChange={() =>
                setHours({
                  days: hours.days.includes(index + 1)
                    ? hours.days.filter(d => d !== index + 1)
                    : [...hours.days, index + 1].sort(),
                })
              }
            />
            {name}
          </label>
        ))}
      </div>
      <label>
        Reason
        <input value={reason} onChange={e => setReason(e.target.value)} minLength={3} required />
      </label>
      <Reauth api={props.api} purpose={purposes.auditReviewSettings()} proof={proof} onProof={setProof} />
      <button
        className="secondary"
        disabled={props.state.busy || reason.trim().length < 3 || !proof || !hours.days.length}
      >
        Save review settings
      </button>
      {(!hours.days.length ? 'Pick at least one review day.' : confirmHint(reason, proof)) && (
        <span className="caption">
          {!hours.days.length ? 'Pick at least one review day.' : confirmHint(reason, proof)}
        </span>
      )}
    </form>
  );
}
