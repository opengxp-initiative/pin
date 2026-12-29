import type { Check } from '../../apps/server/src/iq-oq-reports.ts';

export type { Check };
export type Meta = Pick<Check, 'id' | 'phase' | 'title' | 'requirements'>;
export type Outcome = { status?: Check['status']; detail: string; observed?: Check['observed'] };

/** Thrown inside a check to report a failed expectation with a readable message. */
export class Expectation extends Error {}

export function expect(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Expectation(message);
}

/**
 * Runs checks one after another and keeps every result, so one failure never hides the rest. Error messages from
 * the API are kept; nothing here ever records a password or token.
 */
export class Checks {
  readonly list: Check[] = [];

  async run(meta: Meta, work: () => Promise<Outcome>) {
    try {
      const outcome = await work();
      this.add(meta, outcome.status ?? 'pass', outcome.detail, outcome.observed);
      return true;
    } catch (error) {
      const message = error instanceof Error ? error.message : 'unknown error';
      this.add(meta, 'fail', error instanceof Expectation ? message : `Unexpected error: ${message}`);
      return false;
    }
  }

  notRun(meta: Meta, why: string) {
    this.add(meta, 'not-run', why);
  }

  private add(meta: Meta, status: Check['status'], detail: string, observed?: Check['observed']) {
    this.list.push({ ...meta, status, detail: detail.slice(0, 2000), ...(observed && { observed }) });
  }
}
