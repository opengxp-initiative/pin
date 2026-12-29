import { useEffect, useState } from 'react';
import { message } from '../../api';
import { time } from '../../ui';
import type { PageProps } from '../pages';
import { typeGroups, useActivity, type Filters } from './useActivity';
import './activity.css';

// Administration changes from the Trail, newest first. Filters narrow the list; "Load more" pages back in time.
export function ActivityPage({ api }: PageProps) {
  const [filters, setFilters] = useState<Filters>({ type: '', actor: '', from: '', to: '' });
  const { items, more, loading, error, loadMore } = useActivity(api, filters);
  return (
    <>
      <FilterBar filters={filters} onChange={setFilters} />
      {error && (
        <p className="error" role="alert">
          {message(error)}
        </p>
      )}
      {!loading && !error && items.length === 0 && (
        <p className="caption">No administration changes match these filters.</p>
      )}
      {items.length > 0 && (
        <table className="activity-table">
          <thead>
            <tr>
              <th>When</th>
              <th>Who</th>
              <th>What</th>
            </tr>
          </thead>
          <tbody>
            {items.map(item => (
              <tr key={item.seq}>
                <td className="activity-when">{time(item.at)}</td>
                <td className="activity-who" title={item.actorId}>
                  {item.actorName}
                </td>
                <td>
                  <span>{item.summary}</span>
                  {item.reason && <span className="activity-reason">Reason: {item.reason}</span>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {more && (
        <button className="secondary activity-more" disabled={loading} onClick={loadMore}>
          {loading ? 'Loading…' : 'Load more'}
        </button>
      )}
    </>
  );
}

function FilterBar({ filters, onChange }: { filters: Filters; onChange: (next: Filters) => void }) {
  const set = (key: keyof Filters, value: string) => onChange({ ...filters, [key]: value });
  // The person field applies after a short pause, so a request is not sent for every keystroke.
  const [actor, setActor] = useState(filters.actor);
  useEffect(() => {
    const timer = setTimeout(() => actor !== filters.actor && set('actor', actor.trim()), 350);
    return () => clearTimeout(timer);
  }, [actor]);
  return (
    <form className="activity-filters" onSubmit={event => event.preventDefault()} aria-label="Filter activity">
      <label>
        <span>Kind of change</span>
        <select value={filters.type} onChange={event => set('type', event.target.value)}>
          <option value="">All changes</option>
          {typeGroups.map(group => (
            <option key={group.prefix} value={group.prefix}>
              {group.label}
            </option>
          ))}
        </select>
      </label>
      <label>
        <span>Person id</span>
        <input value={actor} placeholder="For example admin" onChange={event => setActor(event.target.value)} />
      </label>
      <label>
        <span>From</span>
        <input
          type="date"
          value={filters.from}
          max={filters.to || undefined}
          onChange={e => set('from', e.target.value)}
        />
      </label>
      <label>
        <span>To</span>
        <input
          type="date"
          value={filters.to}
          min={filters.from || undefined}
          onChange={e => set('to', e.target.value)}
        />
      </label>
    </form>
  );
}
