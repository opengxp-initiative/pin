import type { Auth } from '../../apps/server/src/auth.ts';
import type { Notifier } from '../../apps/server/src/notifier.ts';
import type { Store } from '../../apps/server/src/store.ts';

export type Reply = { status: number; body: any };
/** One in-process API call. The demo goes through the same routes a client uses, so invariants and the Trail hold. */
export type Call = (method: string, path: string, token?: string, body?: unknown) => Promise<Reply>;

/** What the seed may touch directly: only where no API exists (creating the extra users, draining notifications). */
export interface Internals {
  store: Store;
  auth: Auth;
  notifier: Pick<Notifier, 'tick'>;
}

const fixed = { reason: 'Synthetic demo seed' };

/** Signed-in demo users plus the fresh-authentication proof every governed change needs. */
export class Demo {
  private tokens = new Map<string, string>();

  constructor(
    readonly call: Call,
    private password: string,
    readonly internals: Internals,
    readonly log: (line: string) => void = () => undefined,
  ) {}

  async token(user: string) {
    if (!this.tokens.has(user)) {
      const login = await this.call('POST', '/auth/login', undefined, { username: user, password: this.password });
      if (login.status !== 200) throw new Error(`Demo sign-in failed for ${user} (${login.status})`);
      this.tokens.set(user, login.body.token);
    }
    return this.tokens.get(user)!;
  }

  /** Body fields for a governed change: a reason and the user's own password as proof. Never logged. */
  confirm(extra: Record<string, unknown> = {}) {
    return { ...fixed, password: this.password, ...extra };
  }

  /** Calls as `user`; anything but 2xx stops the seed with the server's own message (never the request body). */
  async as(user: string, method: string, path: string, body?: unknown) {
    const reply = await this.call(method, path, await this.token(user), body);
    if (reply.status >= 300)
      throw new Error(`${method} ${path} as ${user} failed (${reply.status}): ${reply.body?.error ?? 'no message'}`);
    return reply.body;
  }
}
