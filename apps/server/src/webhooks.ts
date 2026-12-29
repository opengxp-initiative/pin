import { z } from 'zod';
import { Context } from './context.ts';
import { adminReader, adminWriter } from './admin-guard.ts';
import { LeaseClaims } from './lease-claims.ts';
import { newSecret, signatureHeader, signingSecrets } from './webhook-signature.ts';
import { id, requireValue, type Db, type RecordData, type Scope } from './store.ts';
import { chainHead } from './trail-chain.ts';

const MAX_ATTEMPTS = 3;
const LEASE_MS = 30_000;
const MAX_PER_TICK = 50;
const retryDelay = (attempts: number) => 1000 * 2 ** attempts;

/**
 * Subscriptions and their signed delivery outbox. Safe with several replicas: events are queued once under the
 * cursor lock, and a delivery is claimed under a lease. Delivery is at-least-once: when an attempt's outcome is
 * unknown (a replica died mid-send) it is retried with the same `webhook-id`, which receivers deduplicate on.
 */

export class Webhooks {
  readonly claims: LeaseClaims;

  constructor(private c: Context) {
    this.claims = new LeaseClaims(c.store, 'delivery');
  }

  routes() {
    const app = this.c.app;
    app.post('/api/v1/webhooks', req => this.create(req));
    app.get('/api/v1/webhooks', req => this.list(req));
    app.get('/api/v1/webhooks/deliveries', req => this.deliveries(req));
    app.post('/api/v1/webhooks/:id/rotate-secret', req => this.rotate(req));
  }

  start() {
    this.c.workers.every('webhooks', 2000, () => this.tick());
  }

  async tick() {
    for (const subscription of await this.c.store.listAcrossWorkspaces('webhook')) {
      if (subscription.enabled) await this.enqueueDeliveries(subscription);
    }
    await this.recover();
    for (let n = 0; n < MAX_PER_TICK; n++) {
      const delivery = await this.claims.claimNext(LEASE_MS, (d, tx) => this.attemptEvent(d, tx));
      if (!delivery) return;
      await this.deliver(delivery);
    }
  }

  /** Only an expired lease is recovered; the retry keeps the delivery id. */
  recover() {
    return this.claims.recoverExpired(d => ({
      ...d,
      status: d.attempts >= MAX_ATTEMPTS ? 'failed' : 'pending',
      nextAttempt: Date.now() + 3000,
      claimedBy: undefined,
      leaseUntil: undefined,
    }));
  }

  private async create(req: any) {
    const { actor: a, body } = await adminWriter(
      this.c,
      req,
      {
        destination: z.literal('fixture'),
        events: z
          .array(z.enum(['run.completed', 'run.failed', 'gate.approved', 'command.succeeded', 'command.uncertain']))
          .min(1),
      },
      'integrations',
    );
    const b = { destination: body.destination, events: body.events };
    const subscription = {
      ...b,
      id: id(),
      workspace: a.workspace,
      actorId: a.id,
      secret: newSecret(),
      enabled: true,
      cursor: 0,
    };
    return this.c.store.transaction(async tx => {
      await this.c.store.lockChain(a.workspace, tx);
      subscription.cursor = (await chainHead(tx, a.workspace))?.seq ?? 0;
      await this.c.store.put('webhook', subscription, a, tx);
      await this.c.store.event(
        a,
        'webhook.created',
        {
          id: subscription.id,
          destination: b.destination,
          events: b.events,
          cursor: subscription.cursor,
          reason: body.reason,
        },
        undefined,
        tx,
      );
      return subscription;
    });
  }

  // Whoever may create a subscription (the integrations area) may see it and its deliveries.
  private async list(req: any) {
    const a = await adminReader(this.c, req, 'integrations');
    return (await this.c.store.list('webhook', a)).map(({ secret, previousSecrets, ...safe }) => safe);
  }

  private async deliveries(req: any) {
    const a = await adminReader(this.c, req, 'integrations');
    return this.c.store.list('delivery', a);
  }

  private async enqueueDeliveries(subscription: RecordData) {
    const c = this.c;
    const scope = await c.store.requireScope(subscription.workspace);
    const events = await c.store.events(subscription.workspace, undefined, subscription.cursor);
    for (const event of events) {
      await c.store.exclusive(async tx => {
        const current = (await c.store.get('webhook', subscription.id, scope, tx))!;
        if (event.seq <= current.cursor) return;
        if (subscription.events.includes(event.type)) {
          const delivery = {
            id: id(),
            subscriptionId: subscription.id,
            eventId: event.seq,
            workspace: subscription.workspace,
            body: JSON.stringify({
              id: event.seq,
              type: event.type,
              runId: event.runId,
              occurredAt: event.createdAt,
            }),
            attempts: 0,
            status: 'pending',
            nextAttempt: Date.now(),
          };
          await c.store.put('delivery', delivery, scope, tx);
        }
        current.cursor = event.seq;
        await c.store.put('webhook', current, scope, tx);
      });
    }
  }

  private async rotate(req: any) {
    const { actor, body } = await adminWriter(
      this.c,
      req,
      {
        overlapHours: z.number().int().min(1).max(168).default(24),
      },
      'integrations',
    );
    const subscriptionId = String(this.c.params(req).id);
    return this.c.store.transaction(async tx => {
      const subscription = await this.c.store.get('webhook', subscriptionId, actor, tx);
      requireValue(subscription, 'Webhook not found', 404);
      const now = Date.now();
      const expiresAt = now + body.overlapHours * 3_600_000;
      const live = (subscription.previousSecrets ?? []).filter((p: any) => p.expiresAt > now);
      subscription.previousSecrets = [...live, { secret: subscription.secret, expiresAt }];
      subscription.secret = newSecret();
      await this.c.store.put('webhook', subscription, actor, tx);
      await this.c.store.event(
        actor,
        'webhook.secret-rotated',
        { id: subscription.id, overlapHours: body.overlapHours, reason: body.reason },
        undefined,
        tx,
      );
      return { id: subscription.id, secret: subscription.secret, previousSecretExpiresAt: expiresAt };
    });
  }

  private async deliver(delivery: RecordData) {
    const c = this.c;
    const scope = await c.store.requireScope(delivery.workspace);
    const subscription = await c.store.get('webhook', delivery.subscriptionId, scope);
    if (!subscription?.enabled)
      // Not an attempt: give the claim back and look again later.
      return this.finish(delivery, scope, {
        status: 'pending',
        attempts: delivery.attempts - 1,
        nextAttempt: Date.now() + 30_000,
      });
    // Only the owned loopback fixture is a destination in this demo; no caller URL reaches fetch.
    const timestamp = String(Math.floor(Date.now() / 1000));
    const signature = signatureHeader(signingSecrets(subscription as any), delivery.id, timestamp, delivery.body);
    try {
      const response = await fetch(`${this.c.fixture.url}/webhook`, {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(5000),
        headers: {
          'content-type': 'application/json',
          'webhook-id': delivery.id,
          'webhook-timestamp': timestamp,
          'webhook-signature': signature,
          'x-pin-subscription': subscription.id,
        },
        body: delivery.body,
      });
      requireValue(response.ok, 'Webhook delivery failed', 502);
      await this.finish(delivery, scope, { status: 'delivered', receipt: await response.json(), error: undefined });
    } catch (e: any) {
      const final = delivery.attempts >= MAX_ATTEMPTS;
      await this.finish(delivery, scope, {
        status: final ? 'failed' : 'pending',
        nextAttempt: Date.now() + retryDelay(delivery.attempts),
        error: e.message,
      });
    }
  }

  private async finish(delivery: RecordData, scope: Scope, patch: RecordData) {
    const settled = await this.claims.settle(delivery, scope, patch, (d, tx) =>
      this.c.store.event(
        { id: 'webhook-worker', workspace: d.workspace },
        `webhook.${d.status as 'delivered' | 'failed' | 'pending'}`,
        { deliveryId: d.id, attempts: d.attempts },
        undefined,
        tx,
      ),
    );
    if (!settled) this.c.app.log.warn({ deliveryId: delivery.id }, 'webhook lease was lost; outcome not recorded');
  }

  private attemptEvent(delivery: RecordData, tx: Db) {
    return this.c.store.event(
      { id: 'webhook-worker', workspace: delivery.workspace },
      'webhook.attempt',
      { deliveryId: delivery.id, attempt: delivery.attempts },
      undefined,
      tx,
    );
  }
}
