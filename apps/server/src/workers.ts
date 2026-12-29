import type { FastifyBaseLogger } from 'fastify';
import { logWorkerError } from './logging.ts';

type Tick = () => Promise<unknown>;
type Worker = { name: string; timer: NodeJS.Timeout; active?: Promise<unknown> };

/**
 * The server's background workers. Each ticks on its own interval with at most one tick in flight, every failure is
 * logged, and with tracing on every tick is one span. Timers never keep the process alive. `stopAll` stops them in
 * reverse start order and waits for ticks in flight, so the database pool is never ended under one. Tests that drive
 * ticks themselves stop a worker by name or keep it off.
 */
export class Workers {
  private running = new Map<string, Worker>();

  constructor(
    private log: FastifyBaseLogger,
    private trace: (name: string, tick: Tick) => Tick = (_name, tick) => tick,
  ) {}

  /** Starts `name`, ticking every `ms`; with `now`, the first tick runs at once. */
  every(name: string, ms: number, tick: Tick, options: { now?: boolean } = {}) {
    if (this.running.has(name)) throw new Error(`Worker ${name} is already running`);
    const traced = this.trace(name, tick);
    const worker = { name } as Worker;
    const run = () => {
      if (worker.active) return;
      worker.active = traced()
        .catch(e => logWorkerError(this.log, name, e))
        .finally(() => {
          worker.active = undefined;
        });
    };
    worker.timer = setInterval(run, ms);
    worker.timer.unref();
    this.running.set(name, worker);
    if (options.now) run();
  }

  get names() {
    return [...this.running.keys()];
  }

  async stop(name: string) {
    const worker = this.running.get(name);
    if (!worker) return;
    this.running.delete(name);
    clearInterval(worker.timer);
    await worker.active;
  }

  async stopAll() {
    for (const name of this.names.reverse()) await this.stop(name);
  }
}
