import { useCallback, useEffect, useRef, useState } from 'react';
import type { PinApi } from '../../api';

export interface ActivityItem {
  seq: number;
  at: string;
  actorId: string;
  actorName: string;
  type: string;
  summary: string;
  target?: string;
  reason?: string;
}
export interface Filters {
  type: string;
  actor: string;
  from: string;
  to: string;
}

/** Type prefixes the server filters by, in plain words. */
export const typeGroups = [
  { prefix: 'user.', label: 'People and roles' },
  { prefix: 'membership.', label: 'Membership' },
  { prefix: 'team.', label: 'Teams' },
  { prefix: 'group.', label: 'Groups' },
  { prefix: 'identity.', label: 'Sign-in and identity' },
  { prefix: 'scim.', label: 'Provisioning tokens' },
  { prefix: 'api-key.', label: 'API keys' },
  { prefix: 'policy.', label: 'Workspace policy' },
  { prefix: 'model.', label: 'Model routes' },
  { prefix: 'budget.', label: 'Budgets' },
  { prefix: 'usecase.', label: 'Use cases' },
  { prefix: 'testset.', label: 'Test sets' },
  { prefix: 'audit-review.', label: 'Audit trail review' },
  { prefix: 'retention.', label: 'Retention' },
  { prefix: 'legal-hold.', label: 'Legal holds' },
  { prefix: 'privacy.', label: 'Privacy screening' },
  { prefix: 'email.', label: 'Email' },
  { prefix: 'mcp.', label: 'MCP server' },
  { prefix: 'webhook.', label: 'Webhooks' },
  { prefix: 'iq-oq.', label: 'Qualification' },
];

interface Page {
  items: ActivityItem[];
  next?: string;
}

const queryOf = (filters: Filters, cursor?: string) => {
  const params = new URLSearchParams({ limit: '50' });
  for (const [key, value] of Object.entries({ ...filters, cursor })) if (value) params.set(key, value);
  return `/admin/activity?${params}`;
};

/** The first page for the filters, and "load more" for the next. A newer filter change drops a late answer. */
export function useActivity(api: PinApi, filters: Filters) {
  const [items, setItems] = useState<ActivityItem[]>([]);
  const [next, setNext] = useState<string>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<unknown>();
  const latest = useRef(0);

  const fetchPage = useCallback(
    async (cursor?: string) => {
      const ticket = ++latest.current;
      setLoading(true);
      try {
        const page = await api.get<Page>(queryOf(filters, cursor));
        if (ticket !== latest.current) return;
        setItems(current => (cursor ? [...current, ...page.items] : page.items));
        setNext(page.next);
        setError(undefined);
      } catch (e) {
        if (ticket === latest.current) setError(e);
      } finally {
        if (ticket === latest.current) setLoading(false);
      }
    },
    [api, filters],
  );
  useEffect(() => void fetchPage(), [fetchPage]);
  return { items, more: next !== undefined, loading, error, loadMore: () => void fetchPage(next) };
}
