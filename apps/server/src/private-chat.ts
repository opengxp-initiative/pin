import type { Policy } from '@pin/core';
import type { Context } from './context.ts';
import { isPrivateLocation, privateRoutes, type RoutingDecision } from './model-routing.ts';
import { resolveApproved } from './registry-model.ts';
import { requireValue, type Actor, type Db, type RecordData, type Scope } from './store.ts';

export const PRIVATE_CHAT_TITLE = 'Private chat';
const DEFAULT_IDLE_MINUTES = 60;
const MINUTE = 60_000;

/** The workspace setting, with its defaults: on, erased after 60 idle minutes. */
export function privateChatSettings(policy: Policy | RecordData) {
  const setting = policy.privateChat ?? {};
  return {
    enabled: setting.enabled !== false,
    maxIdleMinutes: Number(setting.maxIdleMinutes ?? DEFAULT_IDLE_MINUTES),
  };
}

type Request = { mode: string; preset: string; usecaseId?: string; model?: string; conversationId?: string };
type Live = { id: string; actorId: string; lastActivity: Date };

/**
 * Private chat: casual questions whose content the organisation never sees and Pin does not keep. The content is
 * sealed under its own conversation key like any chat and crypto-shredded when the chat ends or goes idle.
 * Every rule here is enforced on the server; the client switch is only a request.
 */
export class PrivateChats {
  constructor(private c: Context) {}

  /** Admission for a private run: policy, capabilities, legal hold, the conversation and a private route. */
  async admit(a: Actor, b: Request, policy: Policy, agent: boolean): Promise<RoutingDecision> {
    const settings = await this.requireAvailable(a, policy);
    requireValue(
      !agent && b.mode === 'chat' && b.preset === 'general' && !b.usecaseId,
      'Private chat is a plain chat with the general assistant: no documents, apps, tools, agents or use cases',
      403,
    );
    if (b.conversationId) await this.requireOpen(a, b.conversationId, settings.maxIdleMinutes);
    return this.route(a, policy, b.model);
  }

  /** What /me tells the client: whether to show the switch. Legal holds are not disclosed here. */
  async availability(a: Actor, policy: Policy) {
    const settings = privateChatSettings(policy);
    const routes = settings.enabled
      ? (await privateRoutes(this.c.store, a, policy, this.c.config.testProvider)).map(r => r.route)
      : [];
    return { ...settings, routes };
  }

  /** The caller's own private conversation, or 404 for anything else (another person's, or an ordinary chat). */
  async own(a: Actor, conversationId: string) {
    const conversation = await this.c.store.get('conversation', conversationId, a);
    requireValue(conversation?.private && conversation.actorId === a.id, 'Private chat not found', 404);
    return conversation;
  }

  /** Destroys the chat's key: its content becomes unreadable and the Trail records `content.erased`. */
  erase(a: Actor, conversationId: string, reason: string) {
    return this.c.store.contentKeys.destroy(a, conversationId, reason, { actor: a });
  }

  /** Signing out or switching workspace ends every private chat of that person in this workspace. */
  async endAllOf(a: Actor, reason: string) {
    for (const chat of await this.live(a)) if (chat.actorId === a.id) await this.erase(a, chat.id, reason);
  }

  /** Shreds every live private chat in the workspace, inside the caller's transaction (policy disable). */
  async endWorkspace(scope: Scope, actor: RecordData, reason: string, tx: Db) {
    for (const chat of await this.live(scope, tx))
      await this.c.store.contentKeys.destroy(scope, chat.id, reason, { actor, client: tx });
  }

  /** Private conversations whose key still exists, with their last activity. */
  async live(scope: Scope, client: Db = this.c.store.pool): Promise<Live[]> {
    const rows = (
      await client.query(
        `SELECT r.id, r.data->>'actorId' AS actor, GREATEST(
           (r.data->>'createdAt')::timestamptz,
           (SELECT max((x.data->>'createdAt')::timestamptz) FROM records x
             WHERE x.workspace=r.workspace AND x.kind='run' AND x.data->>'conversationId'=r.id)) AS last
         FROM records r
         WHERE r.workspace=$1 AND r.tenant=$2 AND r.kind='conversation' AND r.data->>'private'='true'`,
        [scope.workspace, scope.tenant],
      )
    ).rows;
    const live = await this.c.store.contentKeys.liveKeys(
      scope.workspace,
      rows.map(row => row.id),
      client,
    );
    return rows
      .filter(row => live.has(row.id))
      .map(row => ({ id: row.id, actorId: row.actor, lastActivity: new Date(row.last) }));
  }

  /** A follow-up turn joins only the owner's own, still open private chat; an idle one is erased first. */
  private async requireOpen(a: Actor, conversationId: string, maxIdleMinutes: number) {
    const chat = (await this.live(a)).find(item => item.id === conversationId);
    const conversation = chat && (await this.c.store.get('conversation', conversationId, a));
    requireValue(conversation?.private && conversation.actorId === a.id, 'This private chat has ended', 409);
    if (Date.now() - chat!.lastActivity.getTime() < maxIdleMinutes * MINUTE) return;
    await this.c.store.contentKeys.destroy(a, conversationId, 'private-chat-idle');
    throw Object.assign(new Error('This private chat has ended'), { statusCode: 409 });
  }

  // Hosted routes are refused even when the client asks for one; without a request the first private route serves.
  private async route(a: Actor, policy: Policy, requested?: string): Promise<RoutingDecision> {
    if (requested) {
      const route = await resolveApproved(this.c.store, a, requested);
      const allowed = (await privateRoutes(this.c.store, a, policy, this.c.config.testProvider)).some(
        r => r.route === route.route,
      );
      requireValue(
        isPrivateLocation(route) && allowed,
        'Private chat runs only on company-private models; hosted models are refused',
        403,
      );
      return { route: requested, source: 'request', reason: 'Route requested for a private chat' };
    }
    const first = (await privateRoutes(this.c.store, a, policy, this.c.config.testProvider))[0];
    requireValue(first, 'No private model is available for private chat', 409);
    return { route: first.route, source: 'fallback', reason: 'First eligible private route for a private chat' };
  }

  /** Checked at admission and again under the Trail lock after screening. */
  async requireAvailable(a: Actor, policy: Policy, tx?: Db) {
    const settings = privateChatSettings(policy);
    requireValue(settings.enabled, 'Private chat is turned off for this workspace', 403);
    const held = (await this.c.store.list('legal-hold', a, tx, false)).some(
      hold =>
        hold.active === true &&
        (hold.scope?.type === 'workspace' ||
          (hold.scope?.type === 'user' && [a.id, a.personId].includes(hold.scope.id))),
    );
    requireValue(!held, 'Private chat is unavailable while a legal hold applies', 403);
    return settings;
  }
}
