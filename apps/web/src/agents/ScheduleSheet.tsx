import { useState } from 'react';
import { message, type PinApi } from '../api';
import type { WorkspaceState } from '../useWorkspace';
import { Field, Form } from '../settings/Form';
import { Icon } from '../ui';
import { Reauth } from '../Reauth';
import { ModalBackdrop } from '../modal';
import { purposes } from '@pin/core';
import {
  blankScheduleDraft,
  deadlineMinutes,
  formatInZone,
  previewSchedule,
  schedulePayload,
  validateScheduleDraft,
  weekdayNames,
  type CatchUp,
  type Preset,
  type ScheduleDraft,
  type ScheduleSettings,
} from './schedule-draft';
import type { AgentEntry } from './types';
import '../settings/settings.css';
import './agent-sheet.css';
import './schedules.css';

interface Props {
  api: PinApi;
  state: WorkspaceState;
  agent: AgentEntry;
  settings: ScheduleSettings;
  onClose: () => void;
  onSubmitted: () => Promise<void>;
}

/** HIG sheet for proposing a schedule. The owner runs it as themselves; a different person approves it. */
export function ScheduleSheet({ api, state, agent, settings, onClose, onSubmitted }: Props) {
  const [initial] = useState<ScheduleDraft>(() => blankScheduleDraft(settings));
  const [draft, setDraft] = useState<ScheduleDraft>(initial);
  const [attempted, setAttempted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [done, setDone] = useState(false);
  const hosted = state.profile?.modelRoutes?.find(route => route.route === agent.model)?.location === 'hosted';
  const problems = validateScheduleDraft(draft, settings, hosted);
  const preview = previewSchedule(draft, settings);
  const set = <K extends keyof ScheduleDraft>(field: K, value: ScheduleDraft[K]) =>
    setDraft(current => ({ ...current, [field]: value }));
  const shown = (field: keyof typeof problems) => (attempted ? problems[field] : undefined);

  // Escape and a click beside the sheet close it only when that loses nothing typed.
  const dismiss = () => (done || (!busy && draft === initial)) && onClose();

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    setAttempted(true);
    if (Object.keys(problems).length) return;
    setBusy(true);
    setError('');
    try {
      await api.post('/schedules', schedulePayload(draft, { id: agent.id, version: agent.version }));
      await onSubmitted();
      setDone(true);
    } catch (failure) {
      setError(message(failure));
    } finally {
      set('proof', undefined);
      setBusy(false);
    }
  }

  return (
    <ModalBackdrop className="agent-sheet-backdrop" onDismiss={dismiss}>
      <form
        className="agent-sheet"
        role="dialog"
        aria-modal="true"
        aria-labelledby="schedule-sheet-title"
        onSubmit={submit}
        noValidate
      >
        {done ? (
          <Submitted onClose={onClose} />
        ) : (
          <>
            <header className="agent-sheet-head">
              <h2 id="schedule-sheet-title">Schedule {agent.name}</h2>
              <p>Runs as you. It can draft and propose, and it cannot approve or execute anything.</p>
            </header>
            <div className="agent-sheet-body">
              <Form>
                <Fields {...{ api, draft, set, shown, settings, hosted, agent }} preview={preview} />
              </Form>
            </div>
            <footer className="agent-sheet-foot">
              <p className="error" role="alert" hidden={!error}>
                {error}
              </p>
              <button type="button" className="secondary" onClick={onClose}>
                Cancel
              </button>
              <button className="primary" disabled={busy}>
                Submit for Approval
              </button>
            </footer>
          </>
        )}
      </form>
    </ModalBackdrop>
  );
}

function Submitted({ onClose }: { onClose: () => void }) {
  return (
    <>
      <div className="agent-sheet-done" role="status">
        <span className="agent-sheet-done-icon">
          <Icon name="check" size={22} />
        </span>
        <h2 id="schedule-sheet-title">Waiting for approval</h2>
        <p>
          Your schedule is recorded under Schedules. It starts only after a different person approves it, and it stops
          when its delegation ends.
        </p>
      </div>
      <footer className="agent-sheet-foot">
        <button type="button" className="primary" autoFocus onClick={onClose}>
          Done
        </button>
      </footer>
    </>
  );
}

interface FieldsProps {
  api: PinApi;
  draft: ScheduleDraft;
  set: <K extends keyof ScheduleDraft>(field: K, value: ScheduleDraft[K]) => void;
  shown: (field: any) => string | undefined;
  settings: ScheduleSettings;
  hosted: boolean;
  agent: AgentEntry;
  preview: ReturnType<typeof previewSchedule>;
}

function Fields({ api, draft, set, shown, settings, hosted, agent, preview }: FieldsProps) {
  const needsTime = draft.preset === 'daily' || draft.preset === 'weekdays' || draft.preset === 'weekly';
  const deadline = deadlineMinutes(preview.spacing || settings.minIntervalMinutes);
  return (
    <>
      <Field label="Repeat" help={shown('time') ?? shown('cron')}>
        <select value={draft.preset} onChange={e => set('preset', e.target.value as Preset)}>
          <option value="hourly">Hourly</option>
          <option value="daily">Daily at…</option>
          <option value="weekdays">Weekdays at…</option>
          <option value="weekly">Weekly on…</option>
          <option value="custom">Custom cron</option>
        </select>
        {draft.preset === 'weekly' && (
          <select value={draft.weekday} onChange={e => set('weekday', Number(e.target.value))} aria-label="Weekday">
            {weekdayNames.map((name, index) => (
              <option key={name} value={index}>
                {name}
              </option>
            ))}
          </select>
        )}
        {needsTime && (
          <input type="time" value={draft.time} onChange={e => set('time', e.target.value)} aria-label="Time of day" />
        )}
        {draft.preset === 'custom' && (
          <input
            className="mono"
            value={draft.cron}
            onChange={e => set('cron', e.target.value)}
            aria-label="Cron expression"
            aria-invalid={!!shown('cron')}
          />
        )}
      </Field>
      <Field label="Time zone" help={shown('timezone') ?? 'Times follow this zone, including daylight saving.'}>
        <input
          value={draft.timezone}
          onChange={e => set('timezone', e.target.value)}
          aria-invalid={!!shown('timezone')}
        />
      </Field>
      <Field label="Next run">
        <p className="schedule-preview" aria-live="polite">
          {preview.runs.length
            ? `${formatInZone(preview.runs[0], draft.timezone)}, then ${formatInZone(preview.runs[1], draft.timezone)}`
            : 'Not available yet'}
        </p>
      </Field>
      <Field label="If a run is missed">
        <select value={draft.catchUp} onChange={e => set('catchUp', e.target.value as CatchUp)}>
          <option value="skip">Skip it and record the miss</option>
          <option value="once">Run once, if still within {deadline} minutes</option>
        </select>
      </Field>
      <Field label="Input" help={shown('input') ?? `${agent.name} receives this each time it runs.`}>
        <textarea
          rows={4}
          value={draft.input}
          onChange={e => set('input', e.target.value)}
          aria-invalid={!!shown('input')}
        />
      </Field>
      <Field
        label="Delegation"
        help={
          shown('delegation') ??
          `Days this schedule may run before it needs approval again. At most ${settings.delegationMaxDays}.`
        }
      >
        <input
          type="number"
          min={1}
          max={settings.delegationMaxDays}
          value={draft.delegationDays}
          onChange={e => set('delegationDays', e.target.value)}
          aria-invalid={!!shown('delegation')}
        />
      </Field>
      <Field
        label="Cost cap per run"
        help={
          shown('cap') ??
          (hosted
            ? 'USD. This agent uses a hosted model, so every run counts against the paid allowance.'
            : 'USD. Only matters for hosted models; leave 0 for private ones.')
        }
      >
        <input
          type="number"
          min={0}
          max={4.5}
          step={0.01}
          value={draft.capUsd}
          onChange={e => set('capUsd', e.target.value)}
          aria-invalid={!!shown('cap')}
        />
      </Field>
      <Field label="Reason" help={shown('reason') ?? 'Shown to the approver and recorded in the Trail.'}>
        <input value={draft.reason} onChange={e => set('reason', e.target.value)} aria-invalid={!!shown('reason')} />
      </Field>
      <Reauth
        api={api}
        purpose={purposes.schedulePropose()}
        proof={draft.proof}
        onProof={proof => set('proof', proof)}
      />
      {shown('proof') && <p className="error">{shown('proof')}</p>}
    </>
  );
}
