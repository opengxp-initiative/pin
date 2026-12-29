import { useEffect, useRef, useState } from 'react';
import type { PinApi } from '../../api';
import type { AdminChange } from '../../adminChange';
import { membersChange, type GroupDetailView, type GroupMember } from './groupModel';

interface Props {
  api: PinApi;
  group: GroupDetailView;
  members: GroupMember[];
  /** The applied member search, so an empty list can say why. */
  query: string;
  hasMore: boolean;
  /** Members are changed here only for groups made in Pin that the caller may manage. */
  editable: boolean;
  /** The caller, when not a full administrator: they cannot add themselves to a granting group. */
  self?: string;
  /** Why members cannot be changed here, when the reason is the group's model and tool rules. */
  why?: string;
  busy: boolean;
  onSearch: (query: string) => void;
  onMore: () => void;
  onChange: (change: AdminChange) => void;
}

interface Person {
  id: string;
  name: string;
}

export function GroupMembers({
  api,
  group,
  members,
  query,
  hasMore,
  editable,
  self,
  why,
  busy,
  onSearch,
  onMore,
  onChange,
}: Props) {
  const granting = group.grants.roles.length + group.grants.adminAreas.length > 0;
  return (
    <fieldset className="group-members">
      <legend>
        Members{' '}
        <span className="caption">
          {group.memberCount.toLocaleString('en')} {group.memberCount === 1 ? 'member' : 'members'}
        </span>
      </legend>
      {why && <p className="caption">{why}</p>}
      {editable && (
        <PersonPicker
          api={api}
          exclude={new Set([...members.map(m => m.id), ...(granting && self ? [self] : [])])}
          busy={busy}
          onPick={person => onChange(membersChange(group, [person.id], [], person.name))}
        />
      )}
      {(group.memberCount > 0 || query) && <MemberSearch onSearch={onSearch} />}
      {members.length === 0 ? (
        <p className="groups-empty">
          {query
            ? `No member matches “${query}”.`
            : editable
              ? 'No one is in this group yet. Search for a person above to add them.'
              : 'No one is in this group yet. Members arrive when your identity provider sends them.'}
        </p>
      ) : (
        <ul className="group-people">
          {members.map(m => (
            <li key={m.id} className={m.active ? undefined : 'inactive'}>
              <span className="group-person">
                <strong>{m.name}</strong>
                <small>
                  {m.id}
                  {!m.active && ' · inactive'}
                </small>
              </span>
              <span className="group-person-action">
                {editable && (
                  <button
                    type="button"
                    className="text-button"
                    disabled={busy}
                    onClick={() => onChange(membersChange(group, [], [m.id], m.name))}
                  >
                    Remove…
                  </button>
                )}
              </span>
            </li>
          ))}
        </ul>
      )}
      {hasMore && (
        <button type="button" className="secondary" disabled={busy} onClick={onMore}>
          Show more
        </button>
      )}
    </fieldset>
  );
}

/** Filters the member list on the server; waits for a pause in typing. */
function MemberSearch({ onSearch }: { onSearch: (query: string) => void }) {
  const [text, setText] = useState('');
  const applied = useRef('');
  useEffect(() => {
    const wanted = text.trim();
    if (wanted === applied.current) return;
    const timer = setTimeout(() => {
      applied.current = wanted;
      onSearch(wanted);
    }, 300);
    return () => clearTimeout(timer);
  }, [text]);
  return (
    <input
      type="search"
      className="member-search"
      value={text}
      onChange={e => setText(e.target.value)}
      placeholder="Find a member"
      aria-label="Find a member"
    />
  );
}

/** Finds people by name or user id. Uses the people directory when the server offers it, else the member list. */
function PersonPicker({
  api,
  exclude,
  busy,
  onPick,
}: {
  api: PinApi;
  exclude: Set<string>;
  busy: boolean;
  onPick: (p: Person) => void;
}) {
  const [query, setQuery] = useState('');
  const [found, setFound] = useState<{ query: string; people: Person[] }>({ query: '', people: [] });
  useEffect(() => {
    const wanted = query.trim();
    if (!wanted) return;
    let current = true;
    const search = () => searchPeople(api, wanted).then(people => current && setFound({ query: wanted, people }));
    const timer = setTimeout(() => void search(), 250);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [api, query]);
  const typedId = query.trim();
  const shown = found.people.filter(p => !exclude.has(p.id)).slice(0, 6);

  return (
    <div className="person-picker">
      <input
        type="search"
        value={query}
        onChange={e => setQuery(e.target.value)}
        placeholder="Add a person by name or user id"
        aria-label="Find a person to add"
      />
      {typedId && found.query === typedId && (
        <ul className="group-people">
          {shown.map(p => (
            <li key={p.id}>
              <span className="group-person">
                <strong>{p.name}</strong>
                <small>{p.id}</small>
              </span>
              <span className="group-person-action">
                <button type="button" className="text-button" disabled={busy} onClick={() => onPick(p)}>
                  Add…
                </button>
              </span>
            </li>
          ))}
          {shown.length === 0 && (
            <li>
              <span className="group-person">
                <strong>No one found by name</strong>
                <small>Add “{typedId}” as a user id; Pin checks that the person exists.</small>
              </span>
              <span className="group-person-action">
                <button
                  type="button"
                  className="text-button"
                  disabled={busy || exclude.has(typedId)}
                  onClick={() => onPick({ id: typedId, name: typedId })}
                >
                  Add…
                </button>
              </span>
            </li>
          )}
        </ul>
      )}
    </div>
  );
}

async function searchPeople(api: PinApi, query: string): Promise<Person[]> {
  try {
    const page = await api.get<{ items: Person[] }>(`/admin/people?${new URLSearchParams({ query, limit: '8' })}`);
    return page.items;
  } catch {
    // The people directory may not be on this server yet; the plain member list answers small workspaces.
  }
  try {
    const needle = query.toLowerCase();
    const users = await api.get<Person[]>('/users');
    return users.filter(u => u.name.toLowerCase().includes(needle) || u.id.toLowerCase().includes(needle));
  } catch {
    return [];
  }
}
