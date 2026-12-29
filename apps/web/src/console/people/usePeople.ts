import { useCallback, useEffect, useRef, useState } from 'react';
import { message, type PinApi } from '../../api';
import type { Directory, Filters, PersonRow } from './types';

/** Debounce for typing in the search box. */
const typing = 250;

function queryString(filters: Filters, extra: Record<string, string>) {
  const params = new URLSearchParams(extra);
  for (const [key, value] of Object.entries(filters)) if (value) params.set(key, value);
  return params.toString();
}

/** One filtered, keyset-paged list of people. Changing a filter starts over; `more` appends the next page. */
export function usePeople(
  api: PinApi,
  filters: Filters,
  onError: (text: string) => void,
  extra: Record<string, string> = {},
) {
  const [items, setItems] = useState<PersonRow[]>([]);
  const [total, setTotal] = useState(0);
  const [next, setNext] = useState<string>();
  const [loading, setLoading] = useState(true);
  const latest = useRef(0);
  const key = queryString(filters, extra);

  const load = useCallback(
    async (cursor?: string) => {
      const ticket = ++latest.current;
      setLoading(true);
      try {
        const page = await api.get<Directory>(`/admin/people?${key}${cursor ? `&cursor=${cursor}` : ''}`);
        if (ticket !== latest.current) return;
        setItems(current => (cursor ? [...current, ...page.items] : page.items));
        setTotal(page.total);
        setNext(page.next);
      } catch (error) {
        if (ticket === latest.current) onError(message(error));
      } finally {
        if (ticket === latest.current) setLoading(false);
      }
    },
    [api, key],
  );
  // Typing waits a moment; picking a filter takes the same path.
  useEffect(() => {
    const timer = setTimeout(() => void load(), typing);
    return () => clearTimeout(timer);
  }, [load]);

  return { items, total, loading, hasMore: Boolean(next), more: () => load(next), refresh: () => load() };
}
