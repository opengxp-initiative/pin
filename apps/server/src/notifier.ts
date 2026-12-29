import { membersOfGroupsGranting } from './group-grants.ts';
import { Context } from './context.ts';
import { raiseOverdueReview } from './audit-review.ts';
import { enqueueEmail } from './email-outbox.ts';
import type { EmailProvider } from './email-transport.ts';
import { noticesFor, type Notice, type RuleLookup } from './notification-rules.ts';
import type { Db, RecordData, Scope } from './store.ts';

const BATCH = 200;
const FIRST_START_WINDOW = "interval '1 day'";

/**
 * Turns Trail events into in-app notifications and queued emails, the way webhooks consume events: one persistent
 * cursor per workspace, so a restart neither repeats nor skips. On first start only the last day of events counts.
 * Notification ids derive from the event, so a replay can never create a duplicate.
 */
export class Notifier {
  constructor(private c: Context) {}

  start() {
    this.c.workers.every('notifier', 2000, () => this.tick());
  }

  async tick() {
    for (const workspace of await this.c.store.listAcrossWorkspaces('workspace')) {
      const scope = await this.c.store.requireScope(workspace.id);
      await raiseOverdueReview(this.c.store, scope);
      await this.process(scope);
    }
  }

  private async process(scope: Scope) {
    const { store } = this.c;
    const cursor = await this.cursor(scope);
    const events = await store.events(scope.workspace, undefined, cursor, undefined, BATCH);
    if (!events.length) return;
    const lookup = this.lookup(scope);
    const notices: { seq: number; notice: Notice }[] = [];
    for (const event of events)
      for (const notice of await noticesFor({ ...event, data: event.data ?? {} }, lookup))
        notices.push({ seq: event.seq, notice });
    await store.transaction(async tx => {
      // Advisory lock keys are listed next to Store.exclusive.
      await tx.query('SELECT pg_advisory_xact_lock(710005)');
      const provider = await store.get('email-provider', 'email:provider', scope, tx);
      for (const { seq, notice } of notices) await this.deliver(scope, seq, notice, provider, tx);
      await store.put('notifier-cursor', { id: 'notifier:cursor', seq: events.at(-1)!.seq }, scope, tx);
    });
  }

  private async cursor(scope: Scope) {
    const saved = await this.c.store.get('notifier-cursor', 'notifier:cursor', scope);
    if (saved) return Number(saved.seq);
    const old = await this.c.store.pool.query(
      `SELECT COALESCE(max(seq),0) seq FROM events WHERE workspace=$1 AND created_at < now() - ${FIRST_START_WINDOW}`,
      [scope.workspace],
    );
    return Number(old.rows[0].seq);
  }

  private lookup(scope: Scope): RuleLookup {
    const { store } = this.c;
    return {
      run: async runId => (await store.get('run', runId, scope)) as Awaited<ReturnType<RuleLookup['run']>>,
      // QA held directly or through a group (group-grants.ts); full administrators get no duty from a group.
      qaReviewers: async () => {
        const viaGroups = await membersOfGroupsGranting(store, scope, 'qa');
        return (await store.list('user', scope))
          .filter(u => u.active && (u.roles?.includes('qa') || (u.role !== 'admin' && viaGroups.has(u.id))))
          .map(u => u.id);
      },
      admins: async () =>
        (await store.list('user', scope))
          .filter(u => u.role === 'admin' && u.active && u.kind !== 'api')
          .map(u => u.id),
    };
  }

  private async deliver(scope: Scope, seq: number, notice: Notice, provider: RecordData | undefined, tx: Db) {
    const { store } = this.c;
    const prefs = await store.get('notification-prefs', `prefs:${notice.recipientId}`, scope, tx);
    if (prefs?.inApp?.[notice.category] === false && !prefs?.email?.[notice.category]) return;
    const id = `n:${seq}:${notice.recipientId}:${notice.category}`;
    if (await store.get('notification', id, scope, tx)) return;
    const notification = {
      id,
      ...notice,
      eventSeq: seq,
      createdAt: new Date().toISOString(),
      readAt: null,
      inApp: prefs?.inApp?.[notice.category] !== false,
    };
    await store.put('notification', notification, scope, tx);
    if (provider?.enabled && prefs?.emailAddress && prefs.email?.[notice.category])
      await enqueueEmail(this.c, scope, notification, prefs.emailAddress, provider as unknown as EmailProvider, tx);
  }
}
