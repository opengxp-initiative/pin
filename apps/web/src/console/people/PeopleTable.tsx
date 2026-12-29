import type { PersonRow } from './types';
import { areaLabels, dutyLabel, roleLabel } from './types';

interface Props {
  items: PersonRow[];
  selected: Set<string>;
  onToggle: (id: string) => void;
  onToggleAll: () => void;
  onOpen: (id: string) => void;
}

/** Fixed lanes: checkbox, person, role, duties and areas, status. A name opens the person's detail. */
export function PeopleTable({ items, selected, onToggle, onToggleAll, onOpen }: Props) {
  const all = items.length > 0 && items.every(p => selected.has(p.id));
  return (
    <table className="people-table">
      <thead>
        <tr>
          <th className="pick">
            <input type="checkbox" checked={all} onChange={onToggleAll} aria-label="Select everyone shown" />
          </th>
          <th>Person</th>
          <th>Role</th>
          <th>Duties and areas</th>
          <th className="state">Status</th>
        </tr>
      </thead>
      <tbody>
        {items.map(person => (
          <tr key={person.id} className={person.active ? '' : 'ended'}>
            <td className="pick">
              <input
                type="checkbox"
                checked={selected.has(person.id)}
                onChange={() => onToggle(person.id)}
                aria-label={`Select ${person.name}`}
              />
            </td>
            <td>
              <button type="button" className="person-link" onClick={() => onOpen(person.id)}>
                <strong>{person.name}</strong>
                <small>{person.id}</small>
              </button>
            </td>
            <td>{roleLabel(person.role)}</td>
            <td>
              <span className="chips">
                {person.role === 'admin' && <span className="chip">All areas</span>}
                {person.roles.map(duty => (
                  <span key={duty} className="chip duty">
                    {dutyLabel(duty)}
                  </span>
                ))}
                {person.adminAreas.map(area => (
                  <span key={area} className="chip">
                    {areaLabels[area] ?? area}
                  </span>
                ))}
              </span>
            </td>
            <td className="state">
              {person.active ? (
                <span className="status approved">Active</span>
              ) : (
                <span className="status">Deactivated</span>
              )}
              {person.linked && <small>From another workspace</small>}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
