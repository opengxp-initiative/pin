import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TestService } from './harness.ts';
import { FakeSmtp } from './smtp-fake.ts';
import { EmailOutbox } from '../apps/server/src/email-outbox.ts';
import { Webhooks } from '../apps/server/src/webhooks.ts';
import { signatureHeader, verifySignature } from '../apps/server/src/webhook-signature.ts';

let service: TestService;
let smtp: FakeSmtp;
let dir: string;
let admin: string, employee: string;
const demo = { workspace: 'demo', tenant: 'demo-org' };
const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

before(async () => {
  smtp = await new FakeSmtp().start();
  dir = await mkdtemp(join(tmpdir(), 'pin-replica-'));
  await writeFile(join(dir, 'secret'), 'smtp-secret-value-123456\n');
  Object.assign(process.env, {
    PIN_NOTIFIER: 'off',
    PIN_SMTP_ALLOWED_HOSTS: '127.0.0.1',
    PIN_CREDENTIAL_FILE_MAIL_TEST: join(dir, 'secret'),
    PIN_CREDENTIAL_HOSTS_MAIL_TEST: '127.0.0.1',
  });
  service = await TestService.start();
  await service.c.workers.stop('webhooks'); // the tests drive ticks themselves
  [admin, employee] = await Promise.all(['admin', 'employee'].map(u => service.login(u)));
  await service.c.store.put(
    'email-provider',
    {
      id: 'email:provider',
      kind: 'smtp',
      host: '127.0.0.1',
      port: smtp.port,
      security: 'none',
      username: 'pin-mailer',
      credentialRef: 'mail-test',
      from: 'pin@example.test',
      publicUrl: 'http://pin.example.test',
      allowedRecipientDomains: [],
      enabled: true,
      testedFingerprint: 'synthetic',
      testedAt: new Date().toISOString(),
    },
    demo,
  );
});
after(async () => {
  await service.close();
  await smtp.stop();
  await rm(dir, { recursive: true, force: true });
});

const queueMail = (n: string, extra: Record<string, unknown> = {}) =>
  service.c.store.put(
    'email-outbox',
    {
      id: 'm:' + n,
      workspace: 'demo',
      notificationId: n,
      recipientId: 'employee',
      category: 'uncertain',
      to: 'emp@example.test',
      subject: 'Subject ' + n,
      text: 'Body ' + n,
      attempts: 0,
      status: 'pending',
      nextAttempt: 0,
      createdAt: new Date().toISOString(),
      ...extra,
    },
    demo,
  );
const mail = (n: string) => service.c.store.get('email-outbox', 'm:' + n, demo);
const trail = async (type: string) => (await service.c.store.events('demo')).filter(e => e.type === type);

// @req M4-5 FR-21
test('two email workers racing the same pending mail send each exactly once', async () => {
  const names = Array.from({ length: 12 }, (_, i) => 'race' + i);
  await Promise.all(names.map(n => queueMail(n)));
  const before = smtp.messages.length;
  await Promise.all([new EmailOutbox(service.c).tick(), new EmailOutbox(service.c).tick()]);
  assert.equal(smtp.messages.length - before, 12, 'every mail was sent once, none twice');
  for (const n of names) {
    const record = (await mail(n))!;
    assert.deepEqual([record.status, record.attempts], ['sent', 1]);
    assert.equal(record.claimedBy, undefined, 'a settled mail holds no claim');
  }
});

// @req M4-5 M4-2
test('a live email lease is not stolen and an expired one becomes uncertain, never resent', async () => {
  const before = smtp.messages.length;
  await queueMail('live', {
    status: 'dispatching',
    attempts: 1,
    claimedBy: 'other-replica',
    leaseUntil: Date.now() + 60_000,
  });
  await queueMail('dead', {
    status: 'dispatching',
    attempts: 1,
    claimedBy: 'crashed-replica',
    leaseUntil: Date.now() - 1000,
  });
  await new EmailOutbox(service.c).tick();
  const live = (await mail('live'))!;
  assert.deepEqual([live.status, live.claimedBy], ['dispatching', 'other-replica']);
  const dead = (await mail('dead'))!;
  assert.equal(dead.status, 'uncertain');
  assert.match(dead.error, /unknown/);
  assert.equal(smtp.messages.length, before, 'neither was sent');
  assert.ok((await trail('email.uncertain')).some(e => (e.data as any).deliveryId === 'm:dead'));
  await new EmailOutbox(service.c).tick();
  assert.equal(smtp.messages.length, before, 'an uncertain mail stays unsent on later ticks');
  const log = (await service.request('GET', '/admin/email/deliveries', admin)).body;
  assert.equal(log.find((d: { id: string }) => d.id === 'm:dead').status, 'uncertain');
});

// @req M4-5
test('a worker that lost its lease does not overwrite the recovered record, but may settle an uncertain one', async () => {
  const outbox = new EmailOutbox(service.c);
  await queueMail('late');
  const held = (await outbox.claims.claimNext(60_000))!;
  assert.equal(held.id, 'm:late');
  const other = new EmailOutbox(service.c);
  await service.c.store.put('email-outbox', { ...held, claimedBy: other.claims.replicaId }, demo);
  assert.equal(await outbox.claims.settle(held, demo, { status: 'sent' }), false, 'someone else owns it');
  await service.c.store.put('email-outbox', { ...held, status: 'uncertain', leaseUntil: 0 }, demo);
  assert.equal(await outbox.claims.settle(held, demo, { status: 'sent' }), true, 'its own late result is known');
  assert.equal((await mail('late'))!.status, 'sent');
});

// @req M4-5 FR-20
test('two webhook workers racing queued deliveries attempt each once', async () => {
  const hook = (
    await service.request('POST', '/webhooks', admin, {
      destination: 'fixture',
      events: ['run.completed'],
      reason: 'Synthetic receiver',
      password: service.password,
    })
  ).body;
  assert.match(hook.secret, /^whsec_[A-Za-z0-9+/]+=*$/);
  assert.equal(Buffer.from(hook.secret.slice(6), 'base64').length, 32);
  for (let i = 0; i < 6; i++) await service.c.store.event({ id: 'employee', ...demo }, 'run.completed', { i }, 'r' + i);
  const [a, b] = [new Webhooks(service.c), new Webhooks(service.c)];
  await Promise.all([a.tick(), b.tick()]);
  for (let i = 0; i < 100 && !(await settled(hook.id, 6)); i++) await sleep(50);
  const deliveries = (await service.c.store.list('delivery', demo)).filter(d => d.subscriptionId === hook.id);
  assert.equal(deliveries.length, 6, 'each event was queued once');
  assert.ok(deliveries.every(d => d.status === 'delivered' && d.attempts === 1 && d.receipt.verified));
  const attempts = (await trail('webhook.attempt')).filter(e =>
    deliveries.some(d => d.id === (e.data as any).deliveryId),
  );
  assert.equal(attempts.length, 6, 'one attempt event per delivery');
});

const settled = async (subscriptionId: string, count: number) =>
  (await service.c.store.list('delivery', demo)).filter(
    d => d.subscriptionId === subscriptionId && d.status === 'delivered',
  ).length >= count;

// @req M4-5 FR-20
test('webhook leases: a live one is left alone, an expired one is retried under the same delivery id', async () => {
  const base = { subscriptionId: 'none', eventId: 1, workspace: 'demo', body: '{}', nextAttempt: 0 };
  await service.c.store.put(
    'delivery',
    { ...base, id: 'd-live', status: 'dispatching', attempts: 1, claimedBy: 'x', leaseUntil: Date.now() + 60_000 },
    demo,
  );
  await service.c.store.put(
    'delivery',
    { ...base, id: 'd-dead', status: 'dispatching', attempts: 1, claimedBy: 'y', leaseUntil: Date.now() - 1 },
    demo,
  );
  await new Webhooks(service.c).tick();
  const live = (await service.c.store.get('delivery', 'd-live', demo))!;
  assert.deepEqual([live.status, live.claimedBy, live.attempts], ['dispatching', 'x', 1]);
  const dead = (await service.c.store.get('delivery', 'd-dead', demo))!;
  assert.deepEqual([dead.status, dead.attempts, dead.id], ['pending', 1, 'd-dead']);
});

/** The spec's algorithm, written out independently of the server's module. */
const specSignature = (whsec: string, id: string, timestamp: string, body: string) =>
  'v1,' +
  createHmac('sha256', Buffer.from(whsec.replace(/^whsec_/, ''), 'base64'))
    .update(`${id}.${timestamp}.${body}`)
    .digest('base64');

// @req FR-20
test('deliveries follow Standard Webhooks, verified by an independent implementation, with a stable id across retries', async () => {
  const hook = (
    await service.request('POST', '/webhooks', admin, {
      destination: 'fixture',
      events: ['run.failed'],
      reason: 'Synthetic receiver',
      password: service.password,
    })
  ).body;
  const seen: { headers: Record<string, string>; body: string }[] = [];
  const realFetch = globalThis.fetch;
  let failFirst = true;
  globalThis.fetch = (async (url: any, init: any) => {
    if (!String(url).endsWith('/webhook') || !init?.headers?.['webhook-id']) return realFetch(url, init);
    seen.push({ headers: init.headers, body: init.body });
    if (failFirst) {
      failFirst = false;
      throw new Error('simulated network failure');
    }
    return realFetch(url, init);
  }) as typeof fetch;
  try {
    await service.c.store.event({ id: 'employee', ...demo }, 'run.failed', {}, 'rx');
    const worker = new Webhooks(service.c);
    await worker.tick();
    const [delivery] = (await service.c.store.list('delivery', demo)).filter(d => d.subscriptionId === hook.id);
    assert.equal(delivery.status, 'pending');
    await service.c.store.put('delivery', { ...delivery, nextAttempt: 0 }, demo);
    await worker.tick();
    assert.equal(seen.length, 2);
    assert.equal(seen[0].headers['webhook-id'], seen[1].headers['webhook-id'], 'same id on every attempt');
    assert.equal(seen[0].headers['webhook-id'], delivery.id);
    for (const { headers, body } of seen) {
      assert.match(headers['webhook-timestamp'], /^\d{10}$/);
      assert.equal(
        headers['webhook-signature'],
        specSignature(hook.secret, headers['webhook-id'], headers['webhook-timestamp'], body),
      );
      assert.equal(
        Object.keys(headers).some(k => k.startsWith('x-pin-sig') || k === 'x-pin-delivery'),
        false,
      );
    }
    assert.equal((await service.c.store.get('delivery', delivery.id, demo))!.status, 'delivered');

    // Rotation: both secrets sign during the overlap; the old secret alone still verifies.
    const denied = await service.request('POST', `/webhooks/${hook.id}/rotate-secret`, admin, {
      reason: 'Quarterly rotation',
      password: 'not the password',
    });
    assert.ok([401, 403].includes(denied.status), 'fresh authentication is required: ' + denied.status);
    assert.equal(
      (
        await service.request('POST', `/webhooks/${hook.id}/rotate-secret`, employee, {
          reason: 'x',
          password: service.password,
        })
      ).status,
      403,
    );
    const rotated = await service.request('POST', `/webhooks/${hook.id}/rotate-secret`, admin, {
      reason: 'Quarterly rotation',
      password: service.password,
      overlapHours: 2,
    });
    assert.equal(rotated.status, 200, JSON.stringify(rotated.body));
    assert.notEqual(rotated.body.secret, hook.secret);
    const listed = JSON.stringify((await service.request('GET', '/webhooks', admin)).body);
    assert.ok(!listed.includes(rotated.body.secret) && !listed.includes(hook.secret), 'listings never carry secrets');
    assert.equal((await trail('webhook.secret-rotated')).length, 1);
    seen.length = 0;
    await service.c.store.event({ id: 'employee', ...demo }, 'run.failed', {}, 'ry');
    await worker.tick();
    assert.equal(seen.length, 1);
    const { headers, body } = seen[0];
    const entries = headers['webhook-signature'].split(' ');
    assert.equal(entries.length, 2);
    const stamp = (s: string) => specSignature(s, headers['webhook-id'], headers['webhook-timestamp'], body);
    assert.deepEqual(entries.sort(), [stamp(hook.secret), stamp(rotated.body.secret)].sort());
  } finally {
    globalThis.fetch = realFetch;
  }
});

// @req FR-20
test('verification rejects tampering, wrong secrets, stale timestamps and accepts either rotating secret', () => {
  const [one, two] = [
    'whsec_' + Buffer.from('a'.repeat(32)).toString('base64'),
    'whsec_' + Buffer.from('b'.repeat(32)).toString('base64'),
  ];
  const now = Date.now();
  const ts = String(Math.floor(now / 1000));
  const header = signatureHeader([one, two], 'msg_1', ts, '{"a":1}');
  const received = { id: 'msg_1', timestamp: ts, signature: header };
  assert.equal(verifySignature([one], received, '{"a":1}', now), true);
  assert.equal(verifySignature([two], received, '{"a":1}', now), true);
  assert.equal(verifySignature([one], received, '{"a":2}', now), false, 'tampered body');
  assert.equal(verifySignature([one], { ...received, id: 'msg_2' }, '{"a":1}', now), false, 'tampered id');
  assert.equal(
    verifySignature(['whsec_' + Buffer.from('c'.repeat(32)).toString('base64')], received, '{"a":1}', now),
    false,
  );
  assert.equal(
    verifySignature([one], received, '{"a":1}', now + 6 * 60_000),
    false,
    'outside the five minute tolerance',
  );
  assert.equal(verifySignature([one], { ...received, signature: '' }, '{"a":1}', now), false);
});

// @req FR-20
test('a subscription created before the format keeps verifying until it is rotated', async () => {
  const legacy = {
    id: 'legacy-hook',
    workspace: 'demo',
    actorId: 'admin',
    destination: 'fixture',
    events: ['run.completed'],
    secret: 'bare_legacy_secret_value',
    enabled: true,
    cursor: 0,
  };
  const ts = '1700000000';
  const header = signatureHeader([legacy.secret], 'msg_9', ts, '{}');
  const expected = 'v1,' + createHmac('sha256', Buffer.from(legacy.secret)).update(`msg_9.${ts}.{}`).digest('base64');
  assert.equal(header, expected);
});
