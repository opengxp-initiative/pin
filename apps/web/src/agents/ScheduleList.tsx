import { useState } from 'react';
import type { PinApi } from '../api';
import { message } from '../api';
import type { WorkspaceState } from '../useWorkspace';
import { Section } from '../layout';
import { Reauth } from '../Reauth';
import { purposes, type FreshProof } from '@pin/core';
import {
  describeTiming,
  firingLabel,
  formatInZone,
  groupSchedules,
  scheduleChip,
  type Firing,
  type ScheduleEntry,
  type ScheduleGroup,
} from './schedule-draft';
import './schedules.css';

interface Props {
  api: PinApi;
  state: WorkspaceState;
  entries: ScheduleEntry[];
  refresh: () => Promise<void>;
}

/** Every schedule the caller may see, one row each, with its state, next and last run, and firing history. */
export function ScheduleList({ api, state, entries, refresh }: Props) {
  const groups = groupSchedules(entries).filter(group => group.main.status !== 'superseded');
  return (
    <Section eyebrow="Unattended runs" title="Schedules">
      {groups.length ? (
        <ul className="draft-list">
          {groups.map(group => (
            <Row key={group.main.id} {...{ api, state, group, refresh }} />
          ))}
        </ul>
      ) : (
        <p className="caption">
          Use Schedule… on an agent to run it on a timetable. A different person approves it first.
        </p>
      )}
    </Section>
  );
}

type Act = 'pause' | 'resume' | 'retire' | 'update';

function Row({ api, state, group, refresh }: Omit<Props, 'entries'> & { group: ScheduleGroup }) {
  const { main, pending } = group;
  const actor = state.profile?.actor;
  const chip = scheduleChip(main);
  const owner = actor?.id === main.ownerId;
  const reviewer = actor?.role === 'admin' || !!actor?.scopes.includes('gates:decide');
  const live = main.status === 'active' || main.status === 'paused';
  const [act, setAct] = useState<Act>();
  return (
    <li className="draft-row schedule-row">
      <div className="draft-main">
        <strong>{main.agentName}</strong>
        <span className={`status schedule-${chip.tone}`}>{chip.label}</span>
        <span className="caption">v{main.version}</span>
        <span className="draft-actions">
          {live && owner && main.status === 'paused' && (
            <button className="text-button" onClick={() => setAct(main.updateAvailable ? 'update' : 'resume')}>
              {main.updateAvailable ? 'Use new agent version' : 'Resume'}
            </button>
          )}
          {main.status === 'active' && (owner || reviewer) && (
            <button className="text-button" onClick={() => setAct('pause')}>
              Pause
            </button>
          )}
          {live && (owner || reviewer) && (
            <button className="text-button" onClick={() => setAct('retire')}>
              Retire
            </button>
          )}
        </span>
      </div>
      <p className="caption">
        {describeTiming(main)} · {main.catchUp === 'once' ? 'Late run allowed' : 'Missed runs are skipped'}
      </p>
      {live && (
        <p className="caption schedule-times">
          Next run {main.nextFireAt ? formatInZone(main.nextFireAt, main.timezone) : 'none'} · Last run{' '}
          {main.lastFireAt ? formatInZone(Date.parse(main.lastFireAt), main.timezone) : 'none yet'}
        </p>
      )}
      {main.pauseHint && main.status === 'paused' && <p className="draft-feedback">{main.pauseHint}</p>}
      {main.status === 'proposed' && (
        <p className="caption">{owner ? 'Waiting for another person to approve it.' : 'Waiting for approval.'}</p>
      )}
      {pending && <p className="caption">Version {pending.version} is waiting for approval.</p>}
      {act && <ActionForm {...{ api, state, entry: main, act, refresh }} onDone={() => setAct(undefined)} />}
      {main.status !== 'proposed' && <History api={api} id={main.id} timezone={main.timezone} />}
    </li>
  );
}

function ActionForm({
  api,
  state,
  entry,
  act,
  refresh,
  onDone,
}: Omit<Props, 'entries'> & { entry: ScheduleEntry; act: Act; refresh: () => Promise<void>; onDone: () => void }) {
  const [reason, setReason] = useState('');
  const [proof, setProof] = useState<FreshProof>();
  const labels = {
    pause: 'Pause schedule',
    resume: 'Resume schedule',
    retire: 'Retire schedule',
    update: 'Propose on the new version',
  };
  async function confirm() {
    await state.action(
      async () => {
        if (act === 'update')
          await api.post(`/schedules/${entry.id}/revisions`, {
            agentVersion: entry.agentApprovedVersion,
            reason,
            proof,
          });
        else
          await api.post(`/schedules/${entry.id}/decision`, {
            decision: act,
            expectedVersion: entry.version,
            reason,
            proof,
          });
        await refresh();
        onDone();
      },
      act === 'update' ? 'New version proposed; a different person approves it.' : 'Schedule updated.',
    );
    setProof(undefined);
  }
  const purpose =
    act === 'update' ? purposes.scheduleRevise(entry.id) : purposes.scheduleDecide(entry.id, entry.version);
  return (
    <form className="draft-withdraw" onSubmit={event => event.preventDefault()}>
      <input placeholder="Reason" aria-label="Reason" value={reason} onChange={e => setReason(e.target.value)} />
      <Reauth api={api} purpose={purpose} proof={proof} onProof={setProof} />
      <button className="secondary" disabled={state.busy || reason.length < 3 || !proof} onClick={() => void confirm()}>
        {labels[act]}
      </button>
      <button type="button" className="text-button" onClick={onDone}>
        Cancel
      </button>
    </form>
  );
}

function History({ api, id, timezone }: { api: PinApi; id: string; timezone: string }) {
  const [rows, setRows] = useState<Firing[]>();
  const [error, setError] = useState('');
  return (
    <details
      className="schedule-history"
      onToggle={event => {
        if ((event.currentTarget as HTMLDetailsElement).open && !rows)
          api.get<Firing[]>(`/schedules/${id}/firings`).then(setRows, failure => setError(message(failure)));
      }}
    >
      <summary>Run history</summary>
      {error && <p className="draft-feedback">{error}</p>}
      {rows && !rows.length && <p className="caption">Nothing has run yet.</p>}
      {rows?.map(row => (
        <p key={row.id} className="caption schedule-firing">
          <span>{formatInZone(Date.parse(row.fireTime), timezone)}</span>
          <span>{firingLabel(row)}</span>
        </p>
      ))}
    </details>
  );
}
