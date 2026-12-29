import { useEffect, useState } from 'react';
import type { PinApi } from '../../api';
import { CapRow } from '../../BudgetRows';
import { emptyFilters, type Filters } from './types';
import { usePeople } from './usePeople';

interface Props {
  api: PinApi;
  ready: boolean;
  onError: (text: string) => void;
  onSave: (scope: string, subject: string, value: string) => void;
  /** Changes whenever a cap was saved, so the rows reload. */
  version: number;
}

const perPage = '20';

/** Personal caps for one searchable page of active people at a time, never one row for everyone. */
export function PersonalCaps({ api, ready, onError, onSave, version }: Props) {
  const [filters, setFilters] = useState<Filters>({ ...emptyFilters, status: 'active' });
  const people = usePeople(api, filters, onError, { budget: '1', limit: perPage });
  useEffect(() => {
    if (version) void people.refresh();
  }, [version]);
  return (
    <fieldset>
      <legend>People</legend>
      <input
        type="search"
        value={filters.query}
        onChange={e => setFilters({ ...filters, query: e.target.value })}
        placeholder="Search by name or username"
        aria-label="Search people for a personal cap"
      />
      {people.items.length === 0 && !people.loading ? (
        <p className="caption">No one matches. Try a different name or username.</p>
      ) : (
        <table className="budget-table">
          <thead>
            <tr>
              <th>Person</th>
              <th>Cap (USD)</th>
              <th>Settled</th>
              <th>Held</th>
              <th>Uncertain</th>
            </tr>
          </thead>
          <tbody>
            {people.items.map(
              person =>
                person.budget && (
                  <CapRow
                    key={person.id}
                    row={{ subjectId: person.id, label: person.name, ...person.budget }}
                    scope="user"
                    name={`${person.name} (${person.id})`}
                    ready={ready}
                    onSave={onSave}
                  />
                ),
            )}
          </tbody>
        </table>
      )}
      <div className="detail-row">
        <span className="caption">
          {people.total} {people.total === 1 ? 'person' : 'people'}
          {filters.query ? ' match' : ''}. An empty cap means no limit.
        </span>
        {people.hasMore && (
          <button
            type="button"
            className="secondary small"
            disabled={people.loading}
            onClick={() => void people.more()}
          >
            Show more
          </button>
        )}
      </div>
    </fieldset>
  );
}
