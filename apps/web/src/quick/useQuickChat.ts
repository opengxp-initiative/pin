import { isActiveRun } from '@pin/core';
import { useCallback, useEffect, useRef, useState } from 'react';
import { message, type PinApi, type RunDetail } from '../api';
import { followRun } from '../followRun';
import { liveText } from '../UnfinishedRun';

type Run = RunDetail['run'];
const active = (run?: Run) => !!run && isActiveRun(run);

// One chat run at a time, started with the server's default routing (no `model`) and followed until it ends.
export function useQuickChat(api: PinApi) {
  const [run, setRun] = useState<Run>();
  const [error, setError] = useState('');
  const [starting, setStarting] = useState(false);
  const runId = run?.id;
  const following = active(run);
  const latest = useRef(run);
  latest.current = run;

  const refresh = useCallback(
    async (id: string) => {
      const detail = await api.get<RunDetail>(`/runs/${id}`);
      const next = detail.run;
      if (!next.output && active(next)) next.output = liveText(detail.events);
      if (latest.current?.id === id) setRun(next);
    },
    [api],
  );

  useEffect(() => {
    if (!runId || !following) return;
    const abort = new AbortController();
    void followRun(
      api,
      runId,
      0,
      abort.signal,
      () => refresh(runId),
      error => setError(message(error)),
    );
    return () => abort.abort();
  }, [api, runId, following, refresh]);

  const send = useCallback(
    async (input: string, screeningVersion?: number) => {
      setStarting(true);
      setError('');
      try {
        const created = await api.post<Run>('/runs', { mode: 'chat', preset: 'general', input, screeningVersion });
        latest.current = created;
        setRun(created);
      } catch (error) {
        setError(message(error));
      } finally {
        setStarting(false);
      }
    },
    [api],
  );
  const reset = useCallback(() => {
    latest.current = undefined;
    setRun(undefined);
    setError('');
  }, []);
  return { run, error, starting, running: following, send, reset };
}
