import { useState } from 'react';
import type { AdminChange } from '../../adminChange';
import { duties, type Team } from './types';

interface Props {
  ids: string[];
  /** Null when the viewer lacks the Budgets area: team actions then say why they are off. */
  teams: Team[] | null;
  busy: boolean;
  onAsk: (change: AdminChange) => void;
  onClear: () => void;
}

const most = 200;

/** Actions for the selected people. Each opens one confirmation for the whole batch. */
export function BulkBar({ ids, teams, busy, onAsk, onClear }: Props) {
  const [roles, setRoles] = useState<string[]>([]);
  const [teamId, setTeamId] = useState('');
  const tooMany = ids.length > most;
  const off = busy || tooMany;
  const teamName = teams?.find(t => t.id === teamId)?.name ?? '';
  const ask = (action: string, label: string, extra: Record<string, unknown> = {}) =>
    onAsk({
      method: 'POST',
      path: '/admin/people/bulk',
      label: `${label}: ${ids.length} ${ids.length === 1 ? 'person' : 'people'}`,
      body: { action, userIds: ids, ...extra },
      notice: 'Change applied and recorded in the Trail.',
    });
  return (
    <div className="bulk-bar" role="group" aria-label="Change the selected people">
      <div className="bulk-head">
        <strong>{ids.length} selected</strong>
        {tooMany && <span className="caption">Change {most} or fewer at a time.</span>}
        <button type="button" className="text-button" onClick={onClear}>
          Clear selection
        </button>
      </div>
      <div className="bulk-actions">
        <button
          type="button"
          className="secondary small"
          disabled={off}
          onClick={() => ask('deactivate', 'Deactivate')}
        >
          Deactivate
        </button>
        <button
          type="button"
          className="secondary small"
          disabled={off}
          onClick={() => ask('reactivate', 'Reactivate')}
        >
          Reactivate
        </button>
      </div>
      <div className="bulk-actions">
        <span className="caption bulk-label">Duty roles</span>
        {duties.map(duty => (
          <label key={duty.id} className="inline-check">
            <input
              type="checkbox"
              checked={roles.includes(duty.id)}
              onChange={() => setRoles(r => (r.includes(duty.id) ? r.filter(x => x !== duty.id) : [...r, duty.id]))}
            />
            {duty.label}
          </label>
        ))}
        <button
          type="button"
          className="secondary small"
          disabled={off}
          title="Replaces each person’s duty roles with the ones ticked. Tick none to remove them."
          onClick={() => ask('set-duties', `Set duty roles to ${roles.join(', ') || 'none'}`, { roles })}
        >
          Set duty roles
        </button>
      </div>
      <div className="bulk-actions">
        <span className="caption bulk-label">Team</span>
        {teams === null ? (
          <span className="caption">Changing teams needs the Budgets administration area.</span>
        ) : teams.length === 0 ? (
          <span className="caption">No teams yet. Create one on the Budgets page.</span>
        ) : (
          <>
            <select value={teamId} onChange={e => setTeamId(e.target.value)} aria-label="Team">
              <option value="">Choose a team</option>
              {teams.map(team => (
                <option key={team.id} value={team.id}>
                  {team.name}
                </option>
              ))}
            </select>
            {(['add-to-team', 'remove-from-team'] as const).map(action => (
              <button
                key={action}
                type="button"
                className="secondary small"
                disabled={off || !teamId}
                title={teamId ? undefined : 'Choose a team first'}
                onClick={() =>
                  ask(action, `${action === 'add-to-team' ? 'Add to' : 'Remove from'} team ${teamName}`, { teamId })
                }
              >
                {action === 'add-to-team' ? 'Add to team' : 'Remove from team'}
              </button>
            ))}
          </>
        )}
      </div>
    </div>
  );
}
