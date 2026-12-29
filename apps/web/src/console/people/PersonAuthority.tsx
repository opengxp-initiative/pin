import { useEffect, useState } from 'react';
import { purposes } from '@pin/core';
import type { Bundle, PartProps } from './bundle';
import { FromGroups } from './PersonGroups';
import { areaLabels, duties, dutyLabel } from './types';

/** What each group adds that the person does not hold directly. */
const groupItems = (bundle: Bundle, key: 'roles' | 'adminAreas') =>
  bundle.groups.flatMap(g =>
    g.grants[key]
      .filter(id => bundle.effective[key].includes(id) && !bundle.person[key].includes(id))
      .map(id => ({ id, group: g })),
  );

const same = (a: string[], b: string[]) => [...a].sort().join() === [...b].sort().join();

function toggle(list: string[], item: string) {
  return list.includes(item) ? list.filter(x => x !== item) : [...list, item];
}

/** Duty roles (people administrators) and administration areas (full administrators only). */
export function PersonAuthority(props: PartProps & { full: boolean; self: boolean }) {
  return (
    <>
      <Duties {...props} />
      <Areas {...props} />
    </>
  );
}

function Duties({ bundle, busy, self, full, onAsk }: PartProps & { full: boolean; self: boolean }) {
  const { person } = bundle;
  const [roles, setRoles] = useState(person.roles);
  useEffect(() => setRoles(person.roles), [person.roles.join()]);
  const why =
    person.role === 'admin'
      ? 'Administrators cannot hold duty roles.'
      : self && !full
        ? 'You cannot change your own duty roles.'
        : undefined;
  const dirty = !same(roles, person.roles);
  return (
    <fieldset disabled={Boolean(why)}>
      <legend>Duty roles</legend>
      <span className="caption">Direct</span>
      <div className="check-options">
        {duties.map(duty => (
          <label key={duty.id}>
            <input
              type="checkbox"
              checked={roles.includes(duty.id)}
              onChange={() => setRoles(toggle(roles, duty.id))}
            />
            {duty.label}
            <span className="caption"> {duty.note}</span>
          </label>
        ))}
      </div>
      <FromGroups items={groupItems(bundle, 'roles')} label={dutyLabel} />
      <div className="detail-row">
        <span className="caption">{why ?? 'Duty roles read no chats. They are separate from administrator.'}</span>
        <button
          type="button"
          className="secondary small"
          disabled={busy || !dirty || Boolean(why)}
          title={dirty ? undefined : 'No change to save'}
          onClick={() =>
            onAsk({
              method: 'PUT',
              path: `/users/${encodeURIComponent(person.id)}/roles`,
              label: `Set duty roles for ${person.name}: ${roles.join(', ') || 'none'}`,
              body: { roles },
              purpose: purposes.rolesAssign(person.id),
              notice: 'Roles saved and recorded in the Trail.',
            })
          }
        >
          Save duty roles
        </button>
      </div>
    </fieldset>
  );
}

function Areas({ bundle, busy, self, full, onAsk }: PartProps & { full: boolean; self: boolean }) {
  const { person } = bundle;
  const [areas, setAreas] = useState(person.adminAreas);
  useEffect(() => setAreas(person.adminAreas), [person.adminAreas.join()]);
  const why = !full
    ? 'Only a full administrator assigns administration areas.'
    : person.role === 'admin'
      ? 'A full administrator holds every area.'
      : self
        ? 'You cannot change your own areas.'
        : undefined;
  const dirty = !same(areas, person.adminAreas);
  return (
    <fieldset disabled={Boolean(why)}>
      <legend>Administration areas</legend>
      <span className="caption">Direct</span>
      <div className="check-options">
        {Object.entries(areaLabels).map(([id, label]) => (
          <label key={id}>
            <input type="checkbox" checked={areas.includes(id)} onChange={() => setAreas(toggle(areas, id))} />
            {label}
          </label>
        ))}
      </div>
      <FromGroups items={groupItems(bundle, 'adminAreas')} label={id => areaLabels[id] ?? id} />
      <div className="detail-row">
        <span className="caption">{why ?? 'An area lets them administer those settings, never read chats.'}</span>
        <button
          type="button"
          className="secondary small"
          disabled={busy || !dirty || Boolean(why)}
          title={dirty ? undefined : 'No change to save'}
          onClick={() =>
            onAsk({
              method: 'PUT',
              path: `/admin/people/${encodeURIComponent(person.id)}/admin-areas`,
              label: `Set administration areas for ${person.name}: ${areas.join(', ') || 'none'}`,
              body: { areas },
              notice: 'Administration areas saved and recorded in the Trail.',
            })
          }
        >
          Save areas
        </button>
      </div>
    </fieldset>
  );
}
