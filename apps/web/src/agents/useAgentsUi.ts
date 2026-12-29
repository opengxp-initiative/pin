import { useCallback, useEffect, useState } from 'react';
import type { PinApi } from '../api';
import type { AgentEntry, AgentRunSummary } from './types';

/** What the New agent sheet is doing: a fresh draft, or a revision of one of the caller's versions. */
export type SheetTarget = { kind: 'new' } | { kind: 'revise'; entry: AgentEntry };
/** A run the sidebar asked the Agents page to open; `nonce` lets the same run be opened twice. */
export interface RunFocus {
  agentId: string;
  runId: string;
  nonce: number;
}

/** Agents state that the sidebar, the shortcut and the page all touch, so it lives in the workspace shell. */
export function useAgentsUi(api: PinApi) {
  const [runs, setRuns] = useState<AgentRunSummary[]>([]);
  const [sheet, setSheet] = useState<SheetTarget>();
  const [focus, setFocus] = useState<RunFocus>();
  const refreshRuns = useCallback(
    () =>
      api
        .get<AgentRunSummary[]>('/agents/runs?limit=20')
        .then(setRuns)
        .catch(() => undefined),
    [api],
  );
  useEffect(() => {
    void refreshRuns();
    window.addEventListener('focus', refreshRuns);
    return () => window.removeEventListener('focus', refreshRuns);
  }, [refreshRuns]);
  const openRun = (run: AgentRunSummary) => setFocus({ agentId: run.agentId, runId: run.id, nonce: Date.now() });
  return { runs, refreshRuns, sheet, setSheet, focus, openRun };
}
export type AgentsUi = ReturnType<typeof useAgentsUi>;
