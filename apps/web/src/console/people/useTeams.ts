import { useEffect, useState } from 'react';
import type { PinApi } from '../../api';
import type { Team } from './types';

/** Teams, for viewers who may read them (the Budgets area). Null means the viewer cannot, not that there are none. */
export function useTeams(api: PinApi, allowed: boolean, version = 0) {
  const [teams, setTeams] = useState<Team[] | null>(null);
  useEffect(() => {
    if (!allowed) return;
    api
      .get<(Team & { memberIds?: string[] })[]>('/admin/teams')
      .then(list => setTeams(list.map(({ id, name }) => ({ id, name }))))
      .catch(() => setTeams([]));
  }, [api, allowed, version]);
  return allowed ? teams : null;
}
