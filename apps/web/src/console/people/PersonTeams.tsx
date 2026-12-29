import { useEffect, useState } from 'react';
import type { PartProps } from './bundle';
import type { Team } from './types';

/** Teams and the primary team whose budget applies. Editable with the Budgets area; read-only otherwise. */
export function PersonTeams({
  bundle: { person, teams: current, primaryTeamId },
  busy,
  onAsk,
  canEdit,
  teams,
}: PartProps & { canEdit: boolean; teams: Team[] | null }) {
  const held = current.map(t => t.id);
  const [ids, setIds] = useState(held);
  const [primary, setPrimary] = useState(primaryTeamId ?? '');
  useEffect(() => {
    setIds(held);
    setPrimary(primaryTeamId ?? '');
  }, [held.join(), primaryTeamId]);
  const dirty =
    ids.slice().sort().join() !== held.slice().sort().join() || (ids.length > 1 && primary !== (primaryTeamId ?? ''));
  const shown = ids.includes(primary) ? primary : (ids[0] ?? '');

  if (!canEdit || !teams)
    return (
      <fieldset>
        <legend>Teams</legend>
        <p className="caption">
          {current.length
            ? current.map(t => t.name + (t.id === primaryTeamId ? ' (primary)' : '')).join(', ')
            : 'Not in a team.'}{' '}
          Changing teams needs the Budgets administration area.
        </p>
      </fieldset>
    );
  return (
    <fieldset>
      <legend>Teams</legend>
      {teams.length === 0 ? (
        <p className="caption">There are no teams yet. Create one on the Budgets page.</p>
      ) : (
        <div className="check-options">
          {teams.map(team => (
            <label key={team.id}>
              <input
                type="checkbox"
                checked={ids.includes(team.id)}
                onChange={() => setIds(ids.includes(team.id) ? ids.filter(x => x !== team.id) : [...ids, team.id])}
              />
              {team.name}
            </label>
          ))}
        </div>
      )}
      <div className="detail-row">
        {ids.length > 1 ? (
          <select value={shown} onChange={e => setPrimary(e.target.value)} aria-label="Primary team">
            {ids.map(id => (
              <option key={id} value={id}>
                Primary: {teams.find(t => t.id === id)?.name}
              </option>
            ))}
          </select>
        ) : (
          <span className="caption">Only the primary team’s budget applies to a person.</span>
        )}
        <button
          type="button"
          className="secondary small"
          disabled={busy || !dirty}
          title={dirty ? undefined : 'No change to save'}
          onClick={() =>
            onAsk({
              method: 'PUT',
              path: `/admin/members/${encodeURIComponent(person.id)}/teams`,
              label: `Save teams for ${person.name}`,
              body: { teamIds: ids, primaryTeamId: ids.length ? shown : undefined },
              notice: 'Team membership saved.',
            })
          }
        >
          Save teams
        </button>
      </div>
    </fieldset>
  );
}
