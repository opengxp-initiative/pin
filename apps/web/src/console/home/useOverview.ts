import { useCallback, useEffect, useState } from 'react';
import type { PinApi } from '../../api';

export interface AttentionItem {
  id: string;
  severity: 'action' | 'info';
  title: string;
  detail: string;
  page: string;
}
export interface Overview {
  counts: Record<string, number>;
  attention: AttentionItem[];
  status: Record<string, string>;
}

/** The overview, loaded on mount and again when the window regains focus or `refreshKey` changes. */
export function useOverview(api: PinApi, refreshKey = '') {
  const [overview, setOverview] = useState<Overview>();
  const [failed, setFailed] = useState(false);
  const load = useCallback(() => {
    api.get<Overview>('/admin/overview').then(
      next => {
        setOverview(next);
        setFailed(false);
      },
      () => setFailed(true),
    );
  }, [api]);
  useEffect(load, [load, refreshKey]);
  useEffect(() => {
    window.addEventListener('focus', load);
    return () => window.removeEventListener('focus', load);
  }, [load]);
  return { overview, failed, reload: load };
}
