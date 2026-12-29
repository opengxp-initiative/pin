import type { Policy } from '@pin/core';
import type { Context } from './context.ts';
import { PrivateChats, privateChatSettings } from './private-chat.ts';
import type { Scope } from './store.ts';

const MINUTE = 60_000;
const sweeper = (workspace: string) => ({ id: 'private-chat-sweep', workspace });

/**
 * Erases private chats nobody ended: idle past the workspace limit, or in a workspace that turned private chat off.
 * It runs at startup and every minute, so a restart or a closed laptop never leaves private content readable for
 * long. Safe on several replicas without a lease: destroying a key is one conditional UPDATE, so exactly one
 * instance destroys it and writes `content.erased`; the others find it already destroyed and write nothing.
 */
export class PrivateChatSweep {
  private chats: PrivateChats;

  constructor(private c: Context) {
    this.chats = new PrivateChats(c);
  }

  start() {
    this.c.workers.every('private-chat-sweep', this.c.config.workers.privateChatSweepMs, () => this.sweepOnce(), {
      now: true,
    });
  }

  /** One pass over every workspace. `now` is injectable for tests. Returns the number of chats erased. */
  async sweepOnce(now = new Date()): Promise<number> {
    let erased = 0;
    for (const workspace of await this.c.store.listAcrossWorkspaces('workspace')) {
      const scope = await this.c.store.scopeFor(workspace.id);
      if (scope) erased += await this.sweepWorkspace(scope, now);
    }
    return erased;
  }

  private async sweepWorkspace(scope: Scope, now: Date) {
    const settings = privateChatSettings(((await this.c.auth.policy(scope)) ?? {}) as Policy);
    let erased = 0;
    for (const chat of await this.chats.live(scope)) {
      const idle = now.getTime() - chat.lastActivity.getTime() >= settings.maxIdleMinutes * MINUTE;
      if (settings.enabled && !idle) continue;
      const reason = settings.enabled ? 'private-chat-idle' : 'private-chat-disabled';
      const result = await this.c.store.contentKeys.destroy(scope, chat.id, reason, {
        actor: sweeper(scope.workspace),
      });
      if (result.erased) erased++;
    }
    return erased;
  }
}
