import { LeaseClaims } from './lease-claims.ts';
import { Context } from './context.ts';
import { renderEmail } from './email-render.ts';
import { safeError, sendMail, type EmailProvider } from './email-transport.ts';
import type { Db, RecordData, Scope } from './store.ts';

const MAX_ATTEMPTS = 5;
/** Longer than the SMTP connection, greeting and socket timeouts together, so a live send never outlives its lease. */
const LEASE_MS = 120_000;
const MAX_PER_TICK = 50;
export const backoffMs = (attempts: number) => 1000 * 2 ** attempts;

/** Queues one rendered email. The subject and body are final here: delivery only reads them back. */
export async function enqueueEmail(
  c: Context,
  scope: Scope,
  notification: RecordData,
  to: string,
  provider: EmailProvider,
  tx: Db,
) {
  const mail = renderEmail(notification.title, `${provider.publicUrl}/#${notification.section}`);
  await c.store.put(
    'email-outbox',
    {
      id: `m:${notification.id}`,
      workspace: scope.workspace,
      notificationId: notification.id,
      recipientId: notification.recipientId,
      category: notification.category,
      to,
      ...mail,
      attempts: 0,
      status: 'pending',
      nextAttempt: Date.now(),
      createdAt: new Date().toISOString(),
    },
    scope,
    tx,
  );
}

/**
 * Delivers queued email with bounded retries and exponential backoff. Safe with several replicas: a delivery is
 * claimed under a lease before it is sent. Email is at-most-once once an attempt has started: when the outcome of
 * a send is unknown (the replica died or stalled after the claim) the mail is marked `uncertain`, shown to the
 * administrator and never resent automatically. A missed notification is visible and recoverable (the in-app
 * notice always exists); a silent repeat is not. The Trail records the doubt (invariant 6).
 */
export class EmailOutbox {
  readonly claims: LeaseClaims;

  constructor(private c: Context) {
    this.claims = new LeaseClaims(c.store, 'email-outbox');
  }

  start() {
    this.c.workers.every('email-outbox', 2000, () => this.tick());
  }

  async tick() {
    await this.recover();
    for (let n = 0; n < MAX_PER_TICK; n++) {
      const mail = await this.claims.claimNext(LEASE_MS);
      if (!mail) return;
      await this.deliver(mail);
    }
  }

  /** Only an expired lease is recovered. Its send may or may not have reached the mail server, so it is not retried. */
  recover() {
    return this.claims.recoverExpired(
      mail => ({
        ...mail,
        status: 'uncertain',
        error: 'The send outcome is unknown (the sending replica stopped); not resent automatically',
      }),
      (mail, tx) => this.event(mail, 'uncertain', tx),
    );
  }

  private async deliver(mail: RecordData) {
    const scope = await this.c.store.requireScope(mail.workspace);
    const provider = await this.c.store.get('email-provider', 'email:provider', scope);
    if (!provider?.enabled)
      return this.finish(mail, scope, { status: 'skipped', error: 'Email is not enabled for this workspace' });
    try {
      await sendMail(
        provider as unknown as EmailProvider,
        { to: mail.to, subject: mail.subject, text: mail.text },
        this.c.config,
      );
      await this.finish(mail, scope, { status: 'sent', sentAt: new Date().toISOString(), error: undefined });
    } catch (error) {
      const failed = mail.attempts >= MAX_ATTEMPTS;
      await this.finish(mail, scope, {
        status: failed ? 'failed' : 'pending',
        nextAttempt: Date.now() + backoffMs(mail.attempts),
        error: safeError(error),
      });
    }
  }

  private async finish(mail: RecordData, scope: Scope, patch: RecordData) {
    const settled = await this.claims.settle(mail, scope, patch, (record, tx) => this.event(record, record.status, tx));
    if (!settled) this.c.app.log.warn({ deliveryId: mail.id }, 'email lease was lost; outcome not recorded');
  }

  private event(mail: RecordData, status: 'sent' | 'skipped' | 'failed' | 'uncertain' | 'pending', tx: Db) {
    return this.c.store.event(
      { id: 'email-worker', workspace: mail.workspace },
      `email.${status}`,
      { deliveryId: mail.id, category: mail.category, attempts: mail.attempts },
      undefined,
      tx,
    );
  }
}
