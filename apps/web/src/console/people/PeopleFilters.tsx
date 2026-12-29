import { areaLabels, duties, emptyFilters, type Filters, type Team } from './types';

interface Props {
  filters: Filters;
  teams: Team[] | null;
  onChange: (filters: Filters) => void;
}

/** Search by name or username, and narrow by role, duty, area, team and status. */
export function PeopleFilters({ filters, teams, onChange }: Props) {
  const set = (patch: Partial<Filters>) => onChange({ ...filters, ...patch });
  const narrowed = JSON.stringify(filters) !== JSON.stringify(emptyFilters);
  return (
    <div className="people-filters" role="search">
      <input
        type="search"
        value={filters.query}
        onChange={e => set({ query: e.target.value })}
        placeholder="Search by name or username"
        aria-label="Search people"
      />
      <select value={filters.role} onChange={e => set({ role: e.target.value })} aria-label="Role">
        <option value="">Any role</option>
        <option value="employee">Employee</option>
        <option value="reviewer">Reviewer</option>
        <option value="admin">Administrator</option>
      </select>
      <select value={filters.duty} onChange={e => set({ duty: e.target.value })} aria-label="Duty role">
        <option value="">Any duty role</option>
        {duties.map(duty => (
          <option key={duty.id} value={duty.id}>
            {duty.label}
          </option>
        ))}
      </select>
      <select value={filters.area} onChange={e => set({ area: e.target.value })} aria-label="Administration area">
        <option value="">Any area</option>
        {Object.entries(areaLabels).map(([id, label]) => (
          <option key={id} value={id}>
            {label}
          </option>
        ))}
      </select>
      {teams && teams.length > 0 && (
        <select value={filters.team} onChange={e => set({ team: e.target.value })} aria-label="Team">
          <option value="">Any team</option>
          {teams.map(team => (
            <option key={team.id} value={team.id}>
              {team.name}
            </option>
          ))}
        </select>
      )}
      <select
        value={filters.status}
        onChange={e => set({ status: e.target.value as Filters['status'] })}
        aria-label="Status"
      >
        <option value="active">Active</option>
        <option value="inactive">Deactivated</option>
        <option value="all">Everyone</option>
      </select>
      {narrowed && (
        <button type="button" className="text-button" onClick={() => onChange(emptyFilters)}>
          Reset
        </button>
      )}
    </div>
  );
}
