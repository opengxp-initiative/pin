import { useState } from 'react';
import type { PinApi } from '../api';
import type { WorkspaceState } from '../useWorkspace';
import { Section } from '../layout';
import { Reauth } from '../Reauth';
import { purposes, type FreshProof } from '@pin/core';
import type { ScheduleSettings } from './schedule-draft';

interface Props {
  api: PinApi;
  state: WorkspaceState;
  settings: ScheduleSettings;
  onSaved: (settings: ScheduleSettings) => void;
}

/** Admin limits for schedules in this workspace. Saved with reauthentication and recorded in the Trail. */
export function ScheduleSettingsPanel({ api, state, settings, onSaved }: Props) {
  const [draft, setDraft] = useState(settings);
  const [reason, setReason] = useState('');
  const [proof, setProof] = useState<FreshProof>();
  async function save() {
    await state.action(async () => {
      await api.put('/schedule-settings', { ...draft, reason, proof });
      onSaved(draft);
      setReason('');
    }, 'Schedule limits saved.');
    setProof(undefined);
  }
  return (
    <Section eyebrow="Administration" title="Schedule limits">
      <form className="admin-form" onSubmit={event => event.preventDefault()}>
        <label>
          Longest delegation (days, up to 365)
          <input
            type="number"
            min={1}
            max={365}
            value={draft.delegationMaxDays}
            onChange={e => setDraft({ ...draft, delegationMaxDays: Number(e.target.value) })}
          />
        </label>
        <label>
          Shortest time between runs
          <select
            value={draft.minIntervalMinutes}
            onChange={e => setDraft({ ...draft, minIntervalMinutes: Number(e.target.value) as 15 | 60 })}
          >
            <option value={60}>1 hour</option>
            <option value={15}>15 minutes</option>
          </select>
        </label>
        <label>
          Pause after this many failures in a row
          <input
            type="number"
            min={1}
            max={10}
            value={draft.maxConsecutiveFailures}
            onChange={e => setDraft({ ...draft, maxConsecutiveFailures: Number(e.target.value) })}
          />
        </label>
        <label className="settings-check">
          <input
            type="checkbox"
            checked={draft.requireIndependentApprovers}
            onChange={e => setDraft({ ...draft, requireIndependentApprovers: e.target.checked })}
          />
          <span>Approver must differ from the agent&rsquo;s approver (three different people)</span>
        </label>
        <label>
          Reason
          <input value={reason} onChange={e => setReason(e.target.value)} />
        </label>
        <Reauth api={api} purpose={purposes.scheduleSettings()} proof={proof} onProof={setProof} />
        <div className="button-row">
          <button
            className="secondary"
            disabled={state.busy || reason.length < 3 || !proof}
            onClick={() => void save()}
          >
            Save limits
          </button>
        </div>
      </form>
    </Section>
  );
}
