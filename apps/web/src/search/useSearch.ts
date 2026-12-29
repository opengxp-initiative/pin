import { useEffect, useState } from 'react';
import type { PinApi } from '../api';
import { MIN_QUERY, type SearchHit } from './searchModel';

export const DEBOUNCE_MS = 150;
const LIMIT = 20;

export type SearchStatus = 'idle' | 'loading' | 'done' | 'error';

/**
 * Debounced search. Each new query aborts the one in flight. Previous hits stay on screen
 * until the next answer lands, so the list never flashes empty while typing.
 */
export function useSearch(api: PinApi, text: string, enabled: boolean) {
  const [hits, setHits] = useState<SearchHit[]>([]);
  const [status, setStatus] = useState<SearchStatus>('idle');
  const query = text.trim();
  const active = enabled && query.length >= MIN_QUERY;

  useEffect(() => {
    if (!active) {
      setHits([]);
      setStatus('idle');
      return;
    }
    setStatus('loading');
    const controller = new AbortController();
    const timer = setTimeout(() => {
      fetchHits(api, query, controller.signal)
        .then(next => {
          setHits(next);
          setStatus('done');
        })
        .catch(error => {
          if (controller.signal.aborted || error?.name === 'AbortError') return;
          setStatus('error');
        });
    }, DEBOUNCE_MS);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [api, query, active]);

  return { hits, status, query };
}

function fetchHits(api: PinApi, query: string, signal: AbortSignal): Promise<SearchHit[]> {
  return api.getAbortable(`/search?q=${encodeURIComponent(query)}&limit=${LIMIT}`, signal);
}
