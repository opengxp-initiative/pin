import { useEffect, useRef, useState } from 'react';
import type { PinApi } from '../api';
import { searchPages, type ConsolePage } from './catalog';
import { modalOpen } from '../modal';
import { usePeopleHits } from './usePeopleHits';

interface Hit {
  key: string;
  title: string;
  hint: string;
  summary: string;
  open: () => void;
}

interface Props {
  api: PinApi;
  pages: ConsolePage[];
  onOpen: (id: string) => void;
}

// The search field in the console's top bar. It finds settings pages by name and by what they contain, and
// people by name when the viewer may open People.
export function ConsoleSearch({ api, pages, onOpen }: Props) {
  const [query, setQuery] = useState('');
  const [active, setActive] = useState(0);
  const field = useRef<HTMLInputElement>(null);
  const narrow = useNarrow();
  const people = usePeopleHits(
    api,
    query,
    pages.some(page => page.id === 'people'),
  );
  const hits: Hit[] = [
    ...searchPages(pages, query).map(page => ({
      key: page.id,
      title: page.label,
      hint: page.group,
      summary: page.summary,
      open: () => onOpen(page.id),
    })),
    ...people.map(person => ({
      key: `person-${person.id}`,
      title: person.name,
      hint: 'Person',
      summary: `${person.role}${person.active ? '' : ', inactive'} · ${person.id}`,
      open: () => onOpen(`people/${person.id}`),
    })),
  ];
  useFocusShortcut(field);

  function open(hit: Hit) {
    hit.open();
    setQuery('');
    field.current?.blur();
  }
  function onKey(event: React.KeyboardEvent) {
    if (event.key === 'Escape') return setQuery('');
    if (!hits.length) return;
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      const step = event.key === 'ArrowDown' ? 1 : -1;
      setActive(current => (current + step + hits.length) % hits.length);
    }
    if (event.key === 'Enter') open(hits[Math.min(active, hits.length - 1)]);
  }

  return (
    <div className="console-search" role="search">
      <svg className="console-search-glyph" viewBox="0 0 16 16" aria-hidden="true">
        <circle cx="7" cy="7" r="4.5" />
        <path d="m10.5 10.5 3 3" />
      </svg>
      <input
        ref={field}
        type="search"
        value={query}
        placeholder={narrow ? 'Search' : 'Search settings'}
        aria-label="Search settings"
        aria-expanded={!!query}
        aria-controls="console-search-results"
        aria-activedescendant={hits.length ? `console-hit-${hits[Math.min(active, hits.length - 1)].key}` : undefined}
        role="combobox"
        onChange={event => {
          setQuery(event.target.value);
          setActive(0);
        }}
        onKeyDown={onKey}
      />
      {query && (
        <ul className="console-search-results" id="console-search-results" role="listbox">
          {hits.map((hit, index) => (
            <li
              key={hit.key}
              id={`console-hit-${hit.key}`}
              role="option"
              aria-selected={index === active}
              onMouseEnter={() => setActive(index)}
              onMouseDown={event => {
                event.preventDefault();
                open(hit);
              }}
            >
              <span className="console-hit-title">
                {hit.title}
                <span className="console-hit-group">{hit.hint}</span>
              </span>
              <span className="console-hit-summary">{hit.summary}</span>
            </li>
          ))}
          {!hits.length && <li className="console-search-empty">No settings match “{query}”.</li>}
        </ul>
      )}
    </div>
  );
}

// "/" and ⌘K / Ctrl+K put the cursor in the search field, as in other admin consoles.
function useFocusShortcut(field: React.RefObject<HTMLInputElement | null>) {
  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      const typing = event.target instanceof HTMLElement && event.target.closest('input, textarea, select');
      const command = (event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k';
      if (modalOpen()) return;
      if (command || (event.key === '/' && !typing)) {
        event.preventDefault();
        field.current?.focus();
        field.current?.select();
      }
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [field]);
}

/** The bar is too tight for the long placeholder below this width (matches console.css). */
function useNarrow() {
  const query = '(max-width: 760px)';
  const [narrow, setNarrow] = useState(() => window.matchMedia(query).matches);
  useEffect(() => {
    const media = window.matchMedia(query);
    const follow = () => setNarrow(media.matches);
    media.addEventListener('change', follow);
    return () => media.removeEventListener('change', follow);
  }, []);
  return narrow;
}
