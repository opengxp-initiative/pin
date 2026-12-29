import { useEffect, useState } from 'react';
import type { PinApi } from '../api';

export interface PersonHit {
  id: string;
  name: string;
  role: string;
  active: boolean;
}

/** People matching the typed text, from the People directory. Quiet when the endpoint is missing or refuses. */
export function usePeopleHits(api: PinApi, query: string, enabled: boolean): PersonHit[] {
  const [hits, setHits] = useState<PersonHit[]>([]);
  const text = query.trim();
  useEffect(() => {
    if (!enabled || text.length < 2) return setHits([]);
    let current = true;
    const timer = setTimeout(() => {
      api.get<{ items: PersonHit[] }>(`/admin/people?query=${encodeURIComponent(text)}&limit=5`).then(
        result => current && setHits(result.items ?? []),
        () => current && setHits([]),
      );
    }, 200);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [api, text, enabled]);
  return hits;
}
