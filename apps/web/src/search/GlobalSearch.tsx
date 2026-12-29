import { useCallback, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { nativeAvailable, type PinApi } from '../api';
import type { WorkspaceState } from '../useWorkspace';
import { SearchResults, optionId } from './SearchResults';
import { MIN_QUERY, flatten, groupHits, moveIndex, type SearchHit } from './searchModel';
import { useSearch } from './useSearch';
import { modalOpen } from '../modal';
import './search.css';

export { openSearchHit, type SearchHit, type SearchNav } from './searchModel';

/**
 * Global search field with a results popover (ARIA combobox over a listbox).
 * Shortcut: Cmd+F in the Mac app, per Apple HIG. A browser keeps Cmd+F for find in page,
 * so on the web the shortcut is Cmd+K (Ctrl+K elsewhere).
 */
export function GlobalSearch({
  api,
  state,
  onOpen,
}: {
  api: PinApi;
  state: WorkspaceState;
  onOpen: (hit: SearchHit) => void;
}) {
  const listId = useId();
  const input = useRef<HTMLInputElement>(null);
  const root = useRef<HTMLDivElement>(null);
  const [text, setText] = useState('');
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);
  const { hits, status, query } = useSearch(api, text, Boolean(state.profile));
  const groups = useMemo(() => groupHits(hits), [hits]);
  const flat = useMemo(() => flatten(groups), [groups]);
  const tooShort = query.length < MIN_QUERY;
  const showing = open && text.trim().length > 0;

  useEffect(() => setActive(flat.length ? 0 : -1), [flat]);
  useShortcut(input);
  const close = useCallback(() => setOpen(false), []);
  useCloseOnDeactivate(close);

  // The query stays, so the next focus shows the same results; only the popover and focus go.
  function pick(hit: SearchHit | undefined) {
    if (!hit) return;
    setOpen(false);
    input.current?.blur();
    onOpen(hit);
  }

  function onKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      setOpen(true);
      setActive(current => moveIndex(current, event.key === 'ArrowDown' ? 1 : -1, flat.length));
    } else if (event.key === 'Enter') {
      event.preventDefault();
      pick(flat[active]);
    } else if (event.key === 'Escape') {
      event.preventDefault();
      if (showing) setOpen(false);
      else setText('');
    }
  }

  return (
    <div
      className="global-search"
      ref={root}
      role="search"
      onBlur={event => !root.current?.contains(event.relatedTarget) && setOpen(false)}
    >
      <SearchGlyph />
      <input
        ref={input}
        type="text"
        value={text}
        placeholder="Search"
        title={nativeAvailable ? 'Search (⌘F)' : 'Search (⌘K)'}
        role="combobox"
        aria-label="Search"
        aria-expanded={showing}
        aria-controls={listId}
        aria-autocomplete="list"
        aria-activedescendant={showing && active >= 0 ? optionId(listId, active) : undefined}
        autoComplete="off"
        autoCorrect="off"
        spellCheck={false}
        maxLength={200}
        onChange={event => {
          setText(event.target.value);
          setOpen(true);
        }}
        onFocus={() => setOpen(true)}
        onKeyDown={onKeyDown}
      />
      {text && (
        <button
          type="button"
          className="global-search-clear"
          aria-label="Clear search"
          onMouseDown={event => event.preventDefault()}
          onClick={() => {
            setText('');
            input.current?.focus();
          }}
        >
          <svg viewBox="0 0 16 16" aria-hidden="true">
            <circle cx="8" cy="8" r="7" />
            <path d="M5.5 5.5l5 5m0-5l-5 5" />
          </svg>
        </button>
      )}
      {showing && (
        <SearchResults {...{ listId, groups, query, status, active, tooShort }} onHover={setActive} onPick={pick} />
      )}
      <span className="global-search-sr" role="status">
        {showing && status === 'done' ? `${flat.length} results` : ''}
      </span>
    </div>
  );
}

// The popover must not linger over another app, or over this one when it comes back to the front.
function useCloseOnDeactivate(close: () => void) {
  useEffect(() => {
    const onVisibility = () => document.visibilityState === 'hidden' && close();
    window.addEventListener('blur', close);
    window.addEventListener('focus', close);
    document.addEventListener('visibilitychange', onVisibility);
    return () => {
      window.removeEventListener('blur', close);
      window.removeEventListener('focus', close);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [close]);
}

function useShortcut(input: React.RefObject<HTMLInputElement | null>) {
  useEffect(() => {
    const key = nativeAvailable ? 'f' : 'k';
    function onKey(event: globalThis.KeyboardEvent) {
      const modifier = event.metaKey || (!nativeAvailable && event.ctrlKey);
      if (!modifier || event.altKey || event.shiftKey || event.key.toLowerCase() !== key || modalOpen()) return;
      event.preventDefault();
      input.current?.focus();
      input.current?.select();
    }
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [input]);
}

function SearchGlyph() {
  return (
    <svg className="global-search-glyph" viewBox="0 0 16 16" aria-hidden="true">
      <circle cx="6.8" cy="6.8" r="4.6" />
      <path d="M10.4 10.4L14 14" />
    </svg>
  );
}
