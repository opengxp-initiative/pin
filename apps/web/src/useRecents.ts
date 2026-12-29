import { useEffect, useMemo, useRef, useState } from 'react';
import type { Conversation, PinApi, Run } from './api';
import type { Mode } from '@pin/core';

export interface RecentItem extends Conversation {
  mode: Mode;
  run?: Run;
}

// Agent runs belong to the Agents section, not the chat or document lists.
export const isAgentRun = (item: RecentItem) => !!item.run && 'agent' in item.run;

const LOOKUP_LIMIT = 40;

// Conversations carry no mode, so the section lists learn it from each conversation's runs.
export function useRecents(api: PinApi, conversations: Conversation[], current?: Run): RecentItem[] {
  const known = useRef(new Map<string, { mode: Mode; run?: Run }>());
  const [version, setVersion] = useState(0);
  const newest = useMemo(
    () => [...conversations].sort((a, b) => b.createdAt.localeCompare(a.createdAt)).slice(0, LOOKUP_LIMIT),
    [conversations],
  );
  useEffect(() => {
    let live = true;
    const missing = newest.filter(item => !item.mode && !known.current.has(item.id));
    void Promise.all(
      missing.map(async item => {
        const data = await api.get<{ runs: Run[] }>(`/conversations/${item.id}`);
        const run = data.runs.at(-1);
        if (run) known.current.set(item.id, { mode: run.mode, run });
      }),
    )
      .catch(() => undefined)
      .then(() => live && missing.length && setVersion(value => value + 1));
    return () => {
      live = false;
    };
  }, [api, newest]);
  return useMemo(() => {
    if (current) known.current.set(current.conversationId, { mode: current.mode, run: current });
    return newest.flatMap(item => {
      const entry = known.current.get(item.id);
      const mode = item.mode ?? entry?.mode;
      return mode ? [{ ...item, mode, run: entry?.run }] : [];
    });
  }, [newest, current, version]);
}
