import { highlight, type HitGroup, type SearchHit } from './searchModel';
import type { SearchStatus } from './useSearch';

export const optionId = (listId: string, index: number) => `${listId}-option-${index}`;

interface Props {
  listId: string;
  groups: HitGroup[];
  query: string;
  status: SearchStatus;
  active: number;
  tooShort: boolean;
  onHover: (index: number) => void;
  onPick: (hit: SearchHit) => void;
}

// The body keeps a minimum height, so loading, results and "No results" swap without a layout jump.
export function SearchResults({ listId, groups, query, status, active, tooShort, onHover, onPick }: Props) {
  const empty = groups.length === 0;
  return (
    <div className="global-search-popover">
      <ul id={listId} role="listbox" aria-label="Search results" className="global-search-list">
        {groups.map(group => (
          <li key={group.id} role="presentation">
            <div className="global-search-heading" id={`${listId}-${group.id}`}>
              {group.label}
            </div>
            <ul role="group" aria-labelledby={`${listId}-${group.id}`}>
              {group.items.map(({ hit, index }) => (
                <Option
                  key={`${hit.kind}:${hit.id}`}
                  {...{ listId, hit, index, query, onHover, onPick }}
                  active={index === active}
                />
              ))}
            </ul>
          </li>
        ))}
      </ul>
      {empty && <Note status={status} tooShort={tooShort} />}
    </div>
  );
}

function Option(props: {
  listId: string;
  hit: SearchHit;
  index: number;
  query: string;
  active: boolean;
  onHover: (index: number) => void;
  onPick: (hit: SearchHit) => void;
}) {
  const { listId, hit, index, query, active, onHover, onPick } = props;
  return (
    <li
      id={optionId(listId, index)}
      role="option"
      aria-selected={active}
      className={`global-search-option${active ? ' active' : ''}`}
      // mousedown would blur the field and close the popover before the click lands.
      onMouseDown={event => event.preventDefault()}
      onMouseMove={() => !active && onHover(index)}
      onClick={() => onPick(hit)}
    >
      <span className="global-search-title">
        <span className="global-search-text">
          <Marked text={hit.title} query={query} />
        </span>
        {hit.review && <span className="global-search-badge">Review</span>}
      </span>
      {hit.snippet && hit.snippet !== hit.title && (
        <span className="global-search-snippet">
          <Marked text={hit.snippet} query={query} />
        </span>
      )}
    </li>
  );
}

function Note({ status, tooShort }: { status: SearchStatus; tooShort: boolean }) {
  const text = tooShort
    ? 'Keep typing to search'
    : status === 'error'
      ? 'Search is unavailable. Try again.'
      : status === 'done'
        ? 'No results'
        : 'Searching…';
  return <p className="global-search-note">{text}</p>;
}

// Segments render as React text nodes, so nothing in a title or snippet is ever parsed as HTML.
function Marked({ text, query }: { text: string; query: string }) {
  return (
    <>
      {highlight(text, query).map((segment, i) => (segment.match ? <mark key={i}>{segment.text}</mark> : segment.text))}
    </>
  );
}
