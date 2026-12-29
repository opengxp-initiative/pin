import Fastify from 'fastify';
import { z } from 'zod';
import { signingSecrets, verifySignature } from './webhook-signature.ts';
import { Store, digest, requireValue, demoScope, type RecordData } from './store.ts';

export function fixtureService(store: Store, port: number) {
  return new FixtureService(store).start(port);
}

// A stand-in external system on its own port: records, command receipts, signed webhooks and a browser page.
class FixtureService {
  constructor(private store: Store) {}

  async start(port: number) {
    const app = Fastify({ logger: false, bodyLimit: 250000 });
    await this.seed();
    app.get('/records/:id', req => this.record(req));
    app.post('/records/:id', req => this.write(req));
    app.get('/receipts/:commandId', req => this.receipt(req));
    app.post('/webhook', req => this.webhook(req));
    app.get('/browser', async () => browserPage);
    await app.listen({ host: '127.0.0.1', port });
    return app;
  }

  private async seed() {
    const store = this.store;
    if (!(await store.get('fixture', 'SYN-001', demoScope)))
      await store.put(
        'fixture',
        {
          id: 'SYN-001',
          title: 'Synthetic training checklist',
          name: 'Synthetic training checklist',
          content: 'Synthetic training checklist — draft',
          status: 'draft',
          revision: 1,
          digest: digest('Synthetic training checklist — draft'),
        },
        demoScope,
      );
  }

  private async record(req: any) {
    const record = await this.store.get('fixture', (req.params as RecordData).id, demoScope);
    requireValue(record, 'Fixture record not found', 404);
    return record;
  }

  private async write(req: any) {
    const store = this.store;
    const b = z
      .object({ commandId: z.string(), content: z.string().max(200000), expectedDigest: z.string().optional() })
      .parse(req.body);
    return store.exclusive(async tx => {
      const oldReceipt = await store.get('fixture-receipt', receiptKey(b.commandId), demoScope, tx);
      requireValue(!oldReceipt, 'Duplicate command; inspect its previous receipt', 409);
      const record = await store.get('fixture', (req.params as RecordData).id, demoScope, tx);
      requireValue(record, 'Fixture record not found', 404);
      requireValue(
        b.expectedDigest && b.expectedDigest === record.digest,
        'Fixture changed; propose and review current revision',
        409,
      );
      record.content = b.content;
      record.status = 'reviewed';
      record.revision++;
      record.digest = digest(b.content);
      const receipt = {
        id: receiptKey(b.commandId),
        commandId: b.commandId,
        status: 'succeeded',
        record,
        digest: record.digest,
      };
      await store.put('fixture', record, demoScope, tx);
      await store.put('fixture-receipt', receipt, demoScope, tx);
      return receipt;
    });
  }

  private async receipt(req: any) {
    const receipt = await this.store.get(
      'fixture-receipt',
      receiptKey((req.params as RecordData).commandId),
      demoScope,
    );
    requireValue(receipt, 'No receipt for command', 404);
    return receipt;
  }

  private async webhook(req: any) {
    const store = this.store;
    const sid = String(req.headers['x-pin-subscription'] ?? '');
    const received = {
      id: String(req.headers['webhook-id'] ?? ''),
      timestamp: String(req.headers['webhook-timestamp'] ?? ''),
      signature: String(req.headers['webhook-signature'] ?? ''),
    };
    const deliveryId = received.id;
    const located = await store.locate('webhook', sid);
    const subscription = located?.data;
    requireValue(subscription, 'Invalid webhook identity', 401);
    requireValue(
      verifySignature(signingSecrets(subscription as any), received, JSON.stringify(req.body)),
      'Invalid webhook signature or time',
      401,
    );
    // Its own key: the delivery record already holds the delivery id in this workspace, so a receipt under it is never stored.
    const key = 'webhook-receipt-' + deliveryId;
    const prior = await store.get('webhook-receipt', key, located!.scope);
    if (prior) return prior;
    const receipt = { id: key, receivedAt: new Date().toISOString(), verified: true };
    await store.put('webhook-receipt', receipt, located!.scope);
    return receipt;
  }
}

// Records share one id space; the receipt key must differ from the business command ID.
const receiptKey = (commandId: string) => 'fixture-receipt-' + commandId;

const browserPage = `<!DOCTYPE html><html lang="en"><meta charset="utf-8"><title>Pin synthetic fixture</title><h1>Synthetic training portal</h1><p>Isolated browser reading fixture. No patient, customer or production records.</p><dl><dt>Record</dt><dd>SYN-001</dd><dt>Owner</dt><dd>Demo Quality Team</dd></dl></html>`;
