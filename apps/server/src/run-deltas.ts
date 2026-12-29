import type pg from 'pg';
import type { RecordData, Store } from './store.ts';

/** Flush cadence for streamed text: viewers read the Trail, so they see text at most this much later. */
export const DELTA_FLUSH_MS = 100;

type Write = (type: string, data: unknown) => Promise<unknown>;

/**
 * Stores streamed text as one Trail event per flush instead of one per token. Viewers still see only text the Trail
 * holds. Any other event flushes the pending text first, so Trail order matches the stream. A failed write fails
 * every later call, so the run fails as it did with per-token writes.
 */
export class DeltaCoalescer {
  private pending = '';
  private timer?: ReturnType<typeof setTimeout>;
  private tail: Promise<unknown> = Promise.resolve();

  constructor(
    private write: Write,
    private intervalMs = DELTA_FLUSH_MS,
  ) {}

  async event(type: string, data: unknown) {
    if (type !== 'text_delta') {
      this.flush();
      await this.enqueue(() => this.write(type, data));
      return;
    }
    this.pending += (data as { delta?: string }).delta ?? '';
    // A failure here surfaces on the next event or on close().
    this.timer ??= setTimeout(() => void this.flush().catch(() => undefined), this.intervalMs);
    await this.tail;
  }

  /** Stores the pending text. Call before the run's terminal record, so the Trail holds everything shown. */
  async close() {
    await this.flush();
  }

  private flush() {
    clearTimeout(this.timer);
    this.timer = undefined;
    const delta = this.pending;
    this.pending = '';
    return delta ? this.enqueue(() => this.write('text_delta', { delta })) : this.tail;
  }

  private enqueue(job: () => Promise<unknown>) {
    this.tail = this.tail.then(job);
    return this.tail;
  }
}

/**
 * Records on an unfinished run the text its viewers were shown: the stored deltas of its latest attempt.
 * `output` stays empty, because it means a complete answer; `partialOutput` is sealed like it.
 */
export async function recordShownText(store: Store, run: RecordData, client: pg.PoolClient) {
  const text = await shownText(store, run.workspace, run.id, client);
  if (text) run.partialOutput = text;
  else delete run.partialOutput;
}

/** Streamed text since the run's latest `run.resumed`, as stored in the Trail. */
export async function shownText(store: Store, workspace: string, runId: string, client?: pg.PoolClient) {
  const events = await store.events(workspace, runId, 0, client);
  const start = events.map(event => event.type).lastIndexOf('run.resumed') + 1;
  return events
    .slice(start)
    .filter(event => event.type === 'text_delta')
    .map(event => (event.data as { delta?: string })?.delta ?? '')
    .join('');
}
