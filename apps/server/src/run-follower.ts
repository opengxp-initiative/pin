import { setTimeout as sleep } from 'node:timers/promises';
import { isActiveRun } from '@pin/core';
import type { Context } from './context.ts';
import type { RecordData } from './store.ts';

const BATCH = 500;

export interface FollowOptions {
  /**
   * The caller's authority to keep reading, checked before the first read and then every `recheckMs`. It throws to
   * end the follow; the error reaches the caller.
   */
  recheck(): Promise<void>;
  /** Time between reads while nothing new is stored. */
  pollMs: number;
  /** Longest follow; afterwards it ends without the run having ended. */
  maxMs: number;
  /** Time between rechecks; 0 checks on every read. */
  recheckMs?: number;
  signal?: AbortSignal;
  /** Every stored event after the start cursor, in order, each once. */
  onEvents(events: RecordData[]): void | Promise<void>;
  /** A read that found nothing new while the run was still active. */
  onIdle?(): void;
}

/**
 * Follows a run's Trail events until the run ends, for every reader that waits on a run (the event stream, the
 * OpenAI-compatible gateway). The run's status is read before its events, so once a terminal status is seen, the
 * events read after it include everything the run stored before it ended, and the follow ends only when they are
 * all delivered. Returns the ended run, or undefined when the time limit or the signal stopped it first.
 */
export async function followRun(
  c: Context,
  run: { id: string; workspace: string },
  from: number,
  options: FollowOptions,
): Promise<RecordData | undefined> {
  const { pollMs, maxMs, recheckMs = 0, signal } = options;
  const scope = await c.store.requireScope(run.workspace);
  const started = Date.now();
  let cursor = from;
  let checked = -Infinity;
  while (!signal?.aborted && Date.now() - started < maxMs) {
    if (Date.now() - checked >= recheckMs) {
      await options.recheck();
      checked = Date.now();
    }
    const current = await c.store.get('run', run.id, scope);
    const events = await c.store.events(run.workspace, run.id, cursor, undefined, BATCH);
    if (events.length) {
      cursor = events.at(-1)!.seq;
      await options.onEvents(events);
    }
    // A full batch may have more behind it: read on before deciding anything.
    if (events.length === BATCH) continue;
    if (current && !isActiveRun(current)) return current;
    if (!events.length) options.onIdle?.();
    await sleep(pollMs, undefined, { signal }).catch(() => undefined);
  }
  return undefined;
}
