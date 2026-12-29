import type { ModelRouteSummary } from '../../api';
import { rulesLines } from '../groups/rules';
import type { Bundle } from './bundle';

interface GroupItem {
  id: string;
  group: { id: string; name: string };
}

/** Rights that come from a group, so they are shown but not editable on the person. */
export function FromGroups({ items, label }: { items: GroupItem[]; label: (id: string) => string }) {
  if (!items.length) return null;
  const names = [...new Set(items.map(item => item.group.name))];
  return (
    <p className="from-groups">
      {names.map(name => (
        <span key={name}>
          <span className="caption">From group</span> <strong>{name}</strong>:{' '}
          {items
            .filter(item => item.group.name === name)
            .map(item => label(item.id))
            .join(', ')}
        </span>
      ))}
    </p>
  );
}

interface Props {
  bundle: Bundle;
  routes?: ModelRouteSummary[];
  openPage: (id: string) => void;
}

/** The groups the person is in and the model and tool rules they set. */
export function PersonGroups({ bundle: { groups }, routes, openPage }: Props) {
  return (
    <fieldset className="person-groups">
      <legend>Groups</legend>
      {groups.length === 0 ? (
        <p className="caption">
          Not in any group. Their rights and model access are their own and the workspace&rsquo;s.
        </p>
      ) : (
        <ul className="person-group-list">
          {groups.map(group => (
            <li key={group.id}>
              <div className="detail-row">
                <strong>{group.name}</strong>
                <button
                  type="button"
                  className="text-button"
                  onClick={() => openPage(`groups/${encodeURIComponent(group.id)}`)}
                >
                  Open group
                </button>
              </div>
              {rulesLines(group.policy, routes).map(line => (
                <span key={line} className="caption">
                  {line}
                </span>
              ))}
            </li>
          ))}
        </ul>
      )}
    </fieldset>
  );
}
