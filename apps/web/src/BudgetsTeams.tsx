import { useEffect, useState } from 'react';
import { message, type PinApi } from './api';
import type { WorkspaceState } from './useWorkspace';
import { AdminConfirm } from './AdminConfirm';
import type { AdminChange } from './adminChange';

import { CapRow, day, type Overview } from './BudgetRows';
import { PersonalCaps } from './console/people/PersonalCaps';

export function BudgetsTeams({ api, state }: { api: PinApi; state: WorkspaceState }) {
  const [view, setView] = useState<Overview>();
  const [pending, setPending] = useState<AdminChange>();
  const [teamName, setTeamName] = useState('');
  const [saved, setSaved] = useState(0);
  const [reset, setReset] = useState({ resetDay: 1, utcOffsetMinutes: 0 });
  const ready = !state.busy;

  async function refresh() {
    try {
      const next = await api.get<Overview>('/admin/budgets');
      setView(next);
      setReset(next.settings);
    } catch (error) {
      state.setError(message(error));
    }
  }
  useEffect(() => void refresh(), [api]);
  // Every change asks for its own reason and confirmation, bound to that exact change.
  const ask = (change: AdminChange) => setPending(change);
  const setCap = (scope: string, subject: string, value: string) =>
    ask({
      method: 'PUT',
      path: `/admin/budgets/${scope}/${encodeURIComponent(subject)}`,
      label: 'Save budget',
      body: { capUsd: value === '' ? null : Number(value) },
      notice: 'Budget saved and recorded in the Trail.',
    });

  if (!view) return <div className="skeleton" role="status" aria-label="Loading budgets" />;
  return (
    <section className="section admin-form" aria-label="Budgets and teams">
      <div className="section-heading">
        <h3>Budgets &amp; teams</h3>
        <span className="caption">
          Period {day(view.periodStart)} to {day(view.periodEnd)} (UTC)
        </span>
      </div>
      <p className="caption">
        Every paid request must fit the person’s cap, their primary team’s cap and the workspace cap. An empty cap means
        no limit at that layer. Held and uncertain amounts count in full until settled or reconciled.
      </p>
      {pending && (
        <AdminConfirm
          key={`${pending.method} ${pending.path}`}
          api={api}
          state={state}
          change={pending}
          onCancel={() => setPending(undefined)}
          onDone={async () => {
            await refresh();
            setSaved(n => n + 1);
          }}
        />
      )}
      <table className="budget-table">
        <thead>
          <tr>
            <th>Layer</th>
            <th>Cap (USD)</th>
            <th>Settled</th>
            <th>Held</th>
            <th>Uncertain</th>
          </tr>
        </thead>
        <tbody>
          <CapRow row={view.workspace} scope="workspace" name="Workspace" ready={ready} onSave={setCap} />
          {view.teams.map(team => (
            <CapRow
              key={team.subjectId}
              row={team}
              scope="team"
              name={`Team: ${team.label}`}
              ready={ready}
              onSave={setCap}
            />
          ))}
        </tbody>
      </table>
      <PersonalCaps api={api} ready={ready} onError={state.setError} onSave={setCap} version={saved} />
      <fieldset>
        <legend>Teams</legend>
        <div className="form-grid">
          <input
            value={teamName}
            onChange={e => setTeamName(e.target.value)}
            placeholder="New team name"
            aria-label="New team name"
          />
          <button
            type="button"
            className="secondary"
            disabled={!ready || !teamName.trim()}
            onClick={() =>
              ask({
                method: 'POST',
                path: '/admin/teams',
                label: 'Create team',
                body: { name: teamName },
                notice: 'Team created.',
                onSaved: () => setTeamName(''),
              })
            }
          >
            Add team
          </button>
        </div>
        <p className="caption">
          Assign people to teams from the People page; only a person’s primary team’s budget applies to them.
        </p>
      </fieldset>
      <fieldset>
        <legend>Period reset</legend>
        <div className="form-grid">
          <label>
            Day of month (1–28)
            <input
              type="number"
              min={1}
              max={28}
              value={reset.resetDay}
              onChange={e => setReset({ ...reset, resetDay: Number(e.target.value) })}
            />
          </label>
          <label>
            UTC offset (minutes)
            <input
              type="number"
              min={-720}
              max={840}
              step={30}
              value={reset.utcOffsetMinutes}
              onChange={e => setReset({ ...reset, utcOffsetMinutes: Number(e.target.value) })}
            />
          </label>
        </div>
        <button
          type="button"
          className="secondary"
          disabled={!ready}
          onClick={() =>
            ask({
              method: 'PUT',
              path: '/admin/budget-settings',
              label: 'Save period reset',
              body: { ...reset },
              notice: 'Period reset saved.',
            })
          }
        >
          Save reset
        </button>
      </fieldset>
    </section>
  );
}
