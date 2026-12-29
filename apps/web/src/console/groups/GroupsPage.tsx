import { useEffect, useState } from 'react';
import { message } from '../../api';
import { AdminConfirm } from '../../AdminConfirm';
import type { AdminChange } from '../../adminChange';
import type { PageProps } from '../pages';
import { GroupDetail } from './GroupDetail';
import { hasRules } from './rules';
import { createChange, grantSummary, sourceLabel, type GroupPage, type GroupSummary } from './groupModel';
import './groups.css';

const pageSize = 25;

/** Groups give several people the same duty roles or administration areas. The list opens one group at a time. */
export function GroupsPage(props: PageProps) {
  // A link such as #groups/<id> opens that group.
  const [openId, setOpenId] = useState<string | undefined>(
    () => decodeURIComponent(window.location.hash).split('/')[1],
  );
  if (openId)
    return (
      <GroupDetail
        {...props}
        id={openId}
        onBack={() => {
          window.history.replaceState(null, '', '#groups');
          setOpenId(undefined);
        }}
      />
    );
  return <GroupList {...props} onOpen={setOpenId} />;
}

function GroupList({ api, state, onOpen }: PageProps & { onOpen: (id: string) => void }) {
  const [query, setQuery] = useState('');
  const [page, setPage] = useState<GroupPage>();
  const [name, setName] = useState('');
  const [pending, setPending] = useState<AdminChange>();

  async function load(search: string, cursor?: string) {
    const params = new URLSearchParams({
      limit: String(pageSize),
      ...(search && { query: search }),
      ...(cursor && { cursor }),
    });
    try {
      const next = await api.get<GroupPage>(`/admin/groups?${params}`);
      setPage(current => (cursor && current ? { ...next, items: [...current.items, ...next.items] } : next));
    } catch (error) {
      state.setError(message(error));
    }
  }
  useEffect(() => {
    const timer = setTimeout(() => void load(query.trim()), query ? 250 : 0);
    return () => clearTimeout(timer);
  }, [api, query]);

  const create = (event: React.FormEvent) => {
    event.preventDefault();
    const wanted = name.trim();
    if (!wanted) return;
    setPending(
      createChange(wanted, result => {
        setName('');
        onOpen((result as GroupSummary).id);
      }),
    );
  };

  return (
    <section className="section admin-form groups" aria-label="Groups">
      <div className="section-heading">
        <h3>Groups</h3>
        {page && <span className="caption">{page.total === 1 ? '1 group' : `${page.total} groups`}</span>}
      </div>
      <p className="caption">
        Everyone in a group gets the duty roles and administration areas it grants, from their next action. Groups from
        your identity provider keep their members in step with it; you choose what they grant here.
      </p>
      <form className="groups-create" onSubmit={create}>
        <input
          value={name}
          onChange={e => setName(e.target.value)}
          placeholder="New group name, such as QA reviewers"
          aria-label="New group name"
          maxLength={120}
        />
        <button className="primary" disabled={state.busy || !name.trim()}>
          Create group…
        </button>
      </form>
      {pending && (
        <AdminConfirm
          key={pending.label}
          api={api}
          state={state}
          change={pending}
          onCancel={() => setPending(undefined)}
          onDone={() => load(query.trim())}
        />
      )}
      <input
        className="groups-search"
        type="search"
        value={query}
        onChange={e => setQuery(e.target.value)}
        placeholder="Search groups by name"
        aria-label="Search groups"
      />
      {!page ? (
        <div className="skeleton" role="status" aria-label="Loading groups" />
      ) : page.items.length === 0 ? (
        <p className="groups-empty">
          {query.trim()
            ? `No group matches “${query.trim()}”.`
            : 'No groups yet. Create one above to give several people the same duty roles or areas at once.'}
        </p>
      ) : (
        <ul className="group-list">
          {page.items.map(group => (
            <li key={group.id}>
              <button type="button" className="group-row" onClick={() => onOpen(group.id)}>
                <span className="group-row-name">
                  <strong>{group.name}</strong>
                  <small>{grantSummary(group.grants)}</small>
                </span>
                <span className="group-rules-slot">
                  {hasRules(group.policy) && <span className="group-source rules">Rules</span>}
                </span>
                <span className={`group-source ${group.source}`}>{sourceLabel(group.source)}</span>
                <span className="group-count">
                  {group.memberCount === 1 ? '1 person' : `${group.memberCount} people`}
                </span>
                <span className="group-chevron" aria-hidden="true" />
              </button>
            </li>
          ))}
        </ul>
      )}
      {page?.next && (
        <button
          type="button"
          className="secondary"
          disabled={state.busy}
          onClick={() => void load(query.trim(), page.next)}
        >
          Show more groups
        </button>
      )}
    </section>
  );
}
