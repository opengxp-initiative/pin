// Only the stream is needed; `PinApi` satisfies this (and a test can stand in for it without a browser).
interface RunStream {
  streamRunEvents(runId: string, after: number, signal: AbortSignal): AsyncIterable<{ seq: number; type: string }>;
}

const MAX_FAILURES = 3;
const MAX_BACKOFF_MS = 8000;

const BATCH_MS = 300;
const POLL_MS = 1400;

/**
 * Keeps a run's view current until `signal` aborts (the caller aborts once the run has ended). It follows the run's
 * event stream from `after`, resuming after any drop, and batches bursts of events (text deltas) into one `refresh`;
 * `ended` is true when the batch held a run status change. When streaming keeps failing it polls `refresh` instead.
 */
export async function followRun(
  api: RunStream,
  runId: string,
  after: number,
  signal: AbortSignal,
  refresh: (ended: boolean) => Promise<unknown>,
  onError: (error: unknown) => void = () => undefined,
) {
  const report = (error: unknown) => {
    if (!signal.aborted) onError(error);
  };
  let flush: ReturnType<typeof setTimeout> | undefined;
  let ended = false;
  signal.addEventListener('abort', () => clearTimeout(flush), { once: true });
  const onEvent = (event: { type: string }) => {
    ended ||= event.type.startsWith('run.');
    flush ??= setTimeout(() => {
      flush = undefined;
      const batchEnded = ended;
      ended = false;
      refresh(batchEnded).catch(report);
    }, BATCH_MS);
  };
  if ((await stream(api, runId, after, signal, onEvent)) !== 'degraded') return;
  while (!signal.aborted) {
    await refresh(true).catch(report);
    await pause(POLL_MS, signal);
  }
}

// Follows a run over SSE and resumes from the last seq after any drop. 'degraded' when streaming keeps failing.
async function stream(
  api: RunStream,
  runId: string,
  after: number,
  signal: AbortSignal,
  onEvent: (event: { type: string }) => void,
): Promise<'degraded' | 'stopped'> {
  let cursor = after;
  let failures = 0;
  while (!signal.aborted) {
    try {
      for await (const event of api.streamRunEvents(runId, cursor, signal)) {
        cursor = event.seq;
        failures = 0;
        onEvent(event);
      }
      // The server closed the stream, usually because the run ended: have the caller re-read the run even if the
      // refresh after the last event failed, instead of reconnecting to a finished stream forever.
      if (!signal.aborted) onEvent({ type: 'run.stream-end' });
      await pause(1000, signal);
    } catch (error) {
      if (signal.aborted) break;
      if (++failures >= MAX_FAILURES) return 'degraded';
      await pause(Math.min(500 * 2 ** failures, MAX_BACKOFF_MS), signal);
    }
  }
  return 'stopped';
}

function pause(ms: number, signal: AbortSignal) {
  return new Promise<void>(resolve => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        resolve();
      },
      { once: true },
    );
  });
}
