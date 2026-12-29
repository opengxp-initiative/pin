import { useState } from 'react';
import { AdminConfirm } from '../../AdminConfirm';
import type { AdminChange } from '../../adminChange';
import type { PageProps } from '../pages';
import { AddMember } from './AddMember';
import { BulkBar } from './BulkBar';
import { PeopleFilters } from './PeopleFilters';
import { PeopleTable } from './PeopleTable';
import { PersonDetail } from './PersonDetail';
import { emptyFilters, type BulkResults, type Filters } from './types';
import { usePeople } from './usePeople';
import { useTeams } from './useTeams';
import '../../members.css';
import './people.css';

/** Everyone in this workspace: search, filter, change several people at once, or open one person. */
export function PeoplePage({ api, state, openPage }: PageProps) {
  const actor = state.profile?.actor;
  const full = actor?.role === 'admin';
  const canTeams = full || Boolean(actor?.adminAreas?.includes('budgets'));
  const [filters, setFilters] = useState<Filters>(emptyFilters);
  const [selected, setSelected] = useState(new Set<string>());
  const [pending, setPending] = useState<AdminChange>();
  const [outcome, setOutcome] = useState<BulkResults>();
  const [openId, setOpenId] = useState<string>();
  const people = usePeople(api, filters, state.setError);
  const teams = useTeams(api, canTeams);

  const toggle = (id: string) =>
    setSelected(current => {
      const next = new Set(current);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  const toggleAll = () =>
    setSelected(current => {
      const shown = people.items.map(p => p.id);
      const every = shown.every(id => current.has(id));
      return new Set(every ? [...current].filter(id => !shown.includes(id)) : [...current, ...shown]);
    });
  const ask = (change: AdminChange) =>
    setPending({
      ...change,
      onSaved: result => {
        const done = result as BulkResults;
        if (!Array.isArray(done?.results)) return change.onSaved?.(result);
        setOutcome(done);
        // Failed people stay selected so the administrator can see and retry them.
        setSelected(new Set(done.results.filter(r => !r.ok).map(r => r.id)));
        change.onSaved?.(result);
      },
    });
  const confirmation = pending && (
    <AdminConfirm
      key={`${pending.method} ${pending.path} ${JSON.stringify(pending.body)}`}
      api={api}
      state={state}
      change={pending}
      onCancel={() => setPending(undefined)}
      onDone={people.refresh}
    />
  );

  if (openId)
    return (
      <PersonDetail
        api={api}
        state={state}
        id={openId}
        full={full}
        openPage={openPage}
        canTeams={canTeams}
        teams={teams}
        onBack={() => setOpenId(undefined)}
        onChanged={people.refresh}
      />
    );
  const names = new Map(people.items.map(p => [p.id, p.name]));
  const failed = outcome?.results.filter(r => !r.ok) ?? [];
  return (
    <>
      <section className="section admin-form" aria-label="People">
        <div className="section-heading">
          <h3>People</h3>
          <span className="caption" role="status">
            {people.loading ? 'Loading…' : `${people.total} ${people.total === 1 ? 'person' : 'people'}`}
          </span>
        </div>
        <PeopleFilters filters={filters} teams={teams} onChange={setFilters} />
        {selected.size > 0 && (
          <BulkBar
            ids={[...selected]}
            teams={teams}
            busy={state.busy}
            onAsk={ask}
            onClear={() => setSelected(new Set())}
          />
        )}
        {confirmation}
        {outcome && (
          <div className="bulk-outcome" role="status">
            <strong>
              {outcome.results.length - failed.length} of {outcome.results.length} changed
            </strong>
            {failed.map(r => (
              <span key={r.id} className="caption">
                {names.get(r.id) ?? r.id}: {r.error}
              </span>
            ))}
            <button type="button" className="text-button" onClick={() => setOutcome(undefined)}>
              Dismiss
            </button>
          </div>
        )}
        {people.items.length > 0 ? (
          <PeopleTable
            items={people.items}
            selected={selected}
            onToggle={toggle}
            onToggleAll={toggleAll}
            onOpen={setOpenId}
          />
        ) : (
          !people.loading && (
            <p className="empty-note">
              No one matches. Try a different name or username, or reset the filters to see everyone.
            </p>
          )
        )}
        {people.hasMore && (
          <button type="button" className="secondary" disabled={people.loading} onClick={() => void people.more()}>
            Show more ({people.total - people.items.length} left)
          </button>
        )}
      </section>
      <AddMember busy={state.busy} onAsk={ask} />
    </>
  );
}
