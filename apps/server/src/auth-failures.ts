import { PgRateStore } from './rate-limits.ts';
import type { RecordData, Store } from './store.ts';

/** Failures of one account are counted in windows this long; the Trail gets a bounded sample of each. */
export const FAILURE_WINDOW_MS = 10 * 60_000;

/** Why a password sign-in failed, as classes only. The first covers a wrong password, an inactive or unknown account. */
export type FailureReason = 'invalid-credentials' | 'password-sign-in-disabled';

/** Wrong password confirmations of one person within a window before confirmations are refused for a window. */
export const CONFIRM_FAILURE_LIMIT = 5;

/**
 * Failed password sign-ins as content-free `auth.failed` Trail events: the user id, a reason class and a count, never the
 * password or the typed username. An attacker could otherwise grow the hash chain without limit, so an account gets an
 * event on its first failure in a window and again when the window's count reaches 10, 100, 1000 and so on. Each event
 * carries `failures`, the failures since the previous event, so the audit review still adds up to the true count while
 * one account writes at most a handful of events per window. Only existing accounts are recorded: an unknown username
 * has no workspace, and writing it into one would let a stranger append to a customer's chain. The sign-in rate limit
 * (per address) already bounds those guesses.
 */
export class AuthFailures {
  private counts: PgRateStore;

  constructor(private store: Store) {
    this.counts = new PgRateStore(store.pool);
  }

  async record(user: RecordData | undefined, workspace: string | undefined, reason: FailureReason) {
    if (!user || !workspace) return;
    try {
      const { current } = await this.counts.hit(`auth-failed:${workspace}:${user.id}`, FAILURE_WINDOW_MS);
      const previous = current === 1 ? 0 : lastMilestone(current - 1);
      if (current !== 1 && !isMilestone(current)) return;
      await this.store.event({ id: user.id, workspace }, 'auth.failed', {
        method: 'local-password',
        reason,
        failures: current - previous,
        windowMinutes: FAILURE_WINDOW_MS / 60_000,
      });
    } catch {
      // A sign-in refusal must not turn into a server error because the Trail or counter was unavailable.
    }
  }
}

/**
 * Password confirmations (fresh authentication) of one person, across their workspaces since they share one password.
 * The fifth wrong one in ten minutes locks confirmations for ten minutes: a stolen session can then guess at most
 * five passwords per lock, and a locked confirmation costs no scrypt. Each wrong one is already a `fresh-auth.failed`
 * event; the lock adds one `auth.failed` with reason `confirmation-locked` and the count, as sign-in failures do.
 */
export class ConfirmationThrottle {
  private counts: PgRateStore;

  constructor(private store: Store) {
    this.counts = new PgRateStore(store.pool);
  }

  async locked(actor: RecordData) {
    return (await this.counts.peek(lockKey(actor), FAILURE_WINDOW_MS)) > 0;
  }

  async failed(actor: RecordData) {
    const { current } = await this.counts.hit(`confirm-failed:${personKey(actor)}`, FAILURE_WINDOW_MS);
    if (current !== CONFIRM_FAILURE_LIMIT) return;
    await this.counts.hit(lockKey(actor), FAILURE_WINDOW_MS);
    await this.store
      .event(actor, 'auth.failed', {
        method: 'local-password',
        reason: 'confirmation-locked',
        failures: CONFIRM_FAILURE_LIMIT,
        windowMinutes: FAILURE_WINDOW_MS / 60_000,
      })
      .catch(() => undefined);
  }
}

const personKey = (actor: RecordData) => `${actor.tenant}:${actor.personId ?? actor.id}`;
const lockKey = (actor: RecordData) => `confirm-locked:${personKey(actor)}`;
const isMilestone = (n: number) => n >= 10 && /^10*$/.test(String(n));
/** The count at the previous recorded event: 1, or the largest power of ten up to n. */
const lastMilestone = (n: number) => (n < 10 ? 1 : 10 ** (String(n).length - 1));
