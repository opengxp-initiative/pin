import { useEffect, useState } from 'react';
import type { AdminChange } from '../../adminChange';
import { areas, duties, grantsChange, type GroupGrants, type GroupSummary } from './groupModel';

interface Props {
  group: GroupSummary;
  /** A full administrator: the only one who may grant areas. */
  full: boolean;
  /** The group grants areas and the caller is not a full administrator. */
  locked: boolean;
  /** The caller belongs to this group and is not a full administrator. */
  member: boolean;
  busy: boolean;
  onSave: (change: AdminChange) => void;
}

/** Duty and area checkboxes. What is disabled mirrors the server's rules; the server decides. */
export function GrantsEditor({ group, full, locked, member, busy, onSave }: Props) {
  const [grants, setGrants] = useState<GroupGrants>(group.grants);
  useEffect(() => setGrants(group.grants), [group]);
  const disabled = locked || member;
  const changed = JSON.stringify(normal(grants)) !== JSON.stringify(normal(group.grants));
  const toggle = (key: keyof GroupGrants, id: string) =>
    setGrants(current => ({
      ...current,
      [key]: current[key].includes(id) ? current[key].filter(x => x !== id) : [...current[key], id],
    }));

  return (
    <fieldset className="group-grants">
      <legend>What members get</legend>
      <div className="grant-columns">
        <div className="grant-column">
          <span className="grant-heading">Duty roles</span>
          {duties.map(duty => (
            <label key={duty.id} className="grant-option">
              <input
                type="checkbox"
                checked={grants.roles.includes(duty.id)}
                disabled={disabled}
                onChange={() => toggle('roles', duty.id)}
              />
              <span>
                {duty.label}
                <small>{duty.note}</small>
              </span>
            </label>
          ))}
          <p className="caption">Full administrators in the group do not receive duty roles.</p>
        </div>
        <div className="grant-column">
          <span className="grant-heading">Administration areas</span>
          {areas.map(area => (
            <label key={area.id} className="grant-option">
              <input
                type="checkbox"
                checked={grants.adminAreas.includes(area.id)}
                disabled={disabled || !full}
                onChange={() => toggle('adminAreas', area.id)}
              />
              <span>
                {area.label}
                <small>{area.note}</small>
              </span>
            </label>
          ))}
          {!full && <p className="caption">Only a full administrator grants areas, since areas change settings.</p>}
        </div>
      </div>
      {member && <p className="caption">You belong to this group, so another administrator changes what it grants.</p>}
      <button
        type="button"
        className="primary"
        disabled={busy || disabled || !changed}
        onClick={() => onSave(grantsChange(group, normal(grants)))}
      >
        Save grants…
      </button>
    </fieldset>
  );
}

const normal = (g: GroupGrants): GroupGrants => ({
  roles: duties.map(d => d.id).filter(id => g.roles.includes(id)),
  adminAreas: areas.map(a => a.id).filter(id => g.adminAreas.includes(id)),
});
