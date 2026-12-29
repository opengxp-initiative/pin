import { Worker } from 'node:worker_threads';
import type { Limits } from './config.ts';
import { Refusal, type Extracted, type Format, type RefusalCode } from './types.ts';

// Source runs (tsx, tests) load the .ts thread entry; the bundled image loads the .js one next to this file.
const threadEntry = new URL(`./parse-thread.${import.meta.url.endsWith('.ts') ? 'ts' : 'js'}`, import.meta.url);

type ThreadAnswer = { ok: true; result: Extracted } | { ok: false; code: RefusalCode };

/**
 * Runs each parse in its own worker thread with a heap limit and a wall-clock timeout, so a hostile document can
 * exhaust or hang only its own thread. A bounded number run at once; a bounded number wait; the rest are refused.
 */
export class ParseJobs {
  private running = 0;
  private waiting: (() => void)[] = [];

  constructor(
    private limits: Limits,
    private concurrency: number,
    private queue: number,
  ) {}

  async run(format: Format, bytes: Uint8Array): Promise<Extracted> {
    await this.slot();
    try {
      return await this.thread(format, bytes);
    } finally {
      this.running--;
      this.waiting.shift()?.();
    }
  }

  private async slot() {
    if (this.running < this.concurrency) return void this.running++;
    if (this.waiting.length >= this.queue) throw new Refusal('busy');
    await new Promise<void>(resolve => this.waiting.push(resolve));
    this.running++;
  }

  private thread(format: Format, bytes: Uint8Array): Promise<Extracted> {
    const copy = new Uint8Array(bytes);
    const worker = new Worker(threadEntry, {
      workerData: { format, bytes: copy, limits: this.limits },
      transferList: [copy.buffer],
      resourceLimits: { maxOldGenerationSizeMb: this.limits.heapMb, maxYoungGenerationSizeMb: 32, stackSizeMb: 4 },
      stdout: true,
      stderr: true,
    });
    return new Promise<Extracted>((resolve, reject) => {
      const settle = (outcome: () => void) => {
        clearTimeout(timer);
        void worker.terminate();
        outcome();
      };
      const timer = setTimeout(() => settle(() => reject(new Refusal('timeout'))), this.limits.parseTimeoutMs);
      worker.once('message', (answer: ThreadAnswer) =>
        settle(() => (answer.ok ? resolve(answer.result) : reject(new Refusal(answer.code)))),
      );
      worker.once('error', (error: NodeJS.ErrnoException) =>
        settle(() => reject(new Refusal(error.code === 'ERR_WORKER_OUT_OF_MEMORY' ? 'resource_limit' : 'unreadable'))),
      );
      worker.once('exit', () => settle(() => reject(new Refusal('unreadable'))));
    });
  }
}
