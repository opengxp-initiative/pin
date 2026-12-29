import { useEffect, useState } from 'react';
import { message, type PinApi } from './api';
import type { WorkspaceState } from './useWorkspace';
import { AdminConfirm } from './AdminConfirm';
import type { AdminChange } from './adminChange';
import {
  changedLifetime,
  describeMinutes,
  lifetimeChange,
  lifetimeProblem,
  sessionBounds,
  type IdentitySettings,
} from './identity';

/** How long a person may stay signed in, and how long they may sit idle. Applies to every human session. */
export function SessionLifetimeAdmin({ api, state }: { api: PinApi; state: WorkspaceState }) {
  const [settings, setSettings] = useState<IdentitySettings>();
  const [idle, setIdle] = useState('');
  const [absolute, setAbsolute] = useState('');
  const [pending, setPending] = useState<AdminChange>();

  async function load() {
    try {
      const next = await api.get<IdentitySettings>('/identity/settings');
      setSettings(next);
      setIdle(String(next.sessionIdleMinutes));
      setAbsolute(String(next.sessionAbsoluteHours));
    } catch (error) {
      state.setError(message(error));
    }
  }
  useEffect(() => void load(), [api]);

  if (!settings) return <div className="skeleton" role="status" aria-label="Loading sign-in settings" />;
  const idleMinutes = Number(idle);
  const absoluteHours = Number(absolute);
  const problem = lifetimeProblem(idleMinutes, absoluteHours);
  const changed = changedLifetime(settings, idleMinutes, absoluteHours);
  const [idleMin, idleMax] = sessionBounds.idleMinutes;
  const [absMin, absMax] = sessionBounds.absoluteHours;

  function save(event: React.FormEvent) {
    event.preventDefault();
    if (settings && !problem && changed) setPending(lifetimeChange(settings, idleMinutes, absoluteHours));
  }

  return (
    <>
      <form className="section admin-form" onSubmit={save} aria-label="Session lifetime">
        <div className="section-heading">
          <h3>Session lifetime</h3>
        </div>
        <p className="caption">
          When you need this: to match your company's rules for how long a signed-in person may stay signed in.
        </p>
        <p className="caption">
          Now: people are locked after {describeMinutes(settings.sessionIdleMinutes)} without activity and signed out{' '}
          {describeMinutes(settings.sessionAbsoluteHours * 60)} after signing in, however active they are. This applies
          to every human session, on the web and in the Mac app, and also shortens sessions that are already open.
        </p>
        <div className="form-grid">
          <label>
            Lock after inactivity (minutes)
            <input
              type="number"
              min={idleMin}
              max={idleMax}
              step={1}
              value={idle}
              onChange={e => setIdle(e.target.value)}
              aria-invalid={!!problem}
              required
            />
            <span className="caption">
              {idleMin} to {idleMax}
            </span>
          </label>
          <label>
            Maximum session length (hours)
            <input
              type="number"
              min={absMin}
              max={absMax}
              step={1}
              value={absolute}
              onChange={e => setAbsolute(e.target.value)}
              aria-invalid={!!problem}
              required
            />
            <span className="caption">
              {absMin} to {absMax}
            </span>
          </label>
        </div>
        {problem && (
          <p className="error" role="alert">
            {problem}
          </p>
        )}
        <button className="primary" disabled={state.busy || !!problem || !changed}>
          Save session lifetime…
        </button>
        {!problem && !changed && <span className="caption">Change a value to save.</span>}
      </form>
      {pending && (
        <AdminConfirm
          key={pending.path}
          api={api}
          state={state}
          change={pending}
          onCancel={() => setPending(undefined)}
          onDone={load}
        />
      )}
    </>
  );
}
