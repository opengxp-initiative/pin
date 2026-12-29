import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { TestService } from './harness.ts';
import { demoScope } from '../apps/server/src/store.ts';

let service: TestService;
let admin: string, employee: string;
const call = (method: string, path: string, token?: string, body?: unknown) =>
  service.request(method, path, token, body);
const confirm = (reason = 'Recipient says the first copy never arrived') => ({ reason, password: service.password });

const delivery = (id: string, status: string, extra: Record<string, unknown> = {}) => ({
  id,
  workspace: demoScope.workspace,
  notificationId: `n-${id}`,
  recipientId: 'employee',
  category: 'decisions',
  to: 'emp@example.test',
  subject: 'A decision is waiting',
  text: 'Open Pin to see it.',
  attempts: 1,
  status,
  nextAttempt: Date.now(),
  createdAt: new Date().toISOString(),
  ...extra,
});

before(async () => {
  process.env.PIN_NOTIFIER = 'off';
  service = await TestService.start();
  [admin, employee] = await Promise.all(['admin', 'employee'].map(u => service.login(u)));
  await service.c.store.put(
    'email-provider',
    {
      id: 'email:provider',
      kind: 'smtp',
      username: 'u',
      credentialRef: 'mail-test',
      from: 'pin@example.test',
      publicUrl: 'https://pin.example.test',
      allowedRecipientDomains: ['example.test'],
      host: '127.0.0.1',
      port: 2525,
      security: 'none',
      enabled: true,
      testedFingerprint: null,
      testedAt: null,
    },
    demoScope,
  );
  for (const mail of [
    delivery('u1', 'uncertain', { error: 'The send outcome is unknown' }),
    delivery('u2', 'uncertain'),
    delivery('s1', 'sent'),
  ])
    await service.c.store.put('email-outbox', mail, demoScope);
});
after(() => service.close());

// @req FR-21 M4-5 M5-1
test('the delivery log filters to uncertain and shows what a resend replaced', async () => {
  const rows = (await call('GET', '/admin/email/deliveries?status=uncertain', admin)).body;
  assert.deepEqual(rows.map((r: any) => r.id).sort(), ['u1', 'u2']);
  assert.equal((await call('GET', '/admin/email/deliveries', admin)).body.length, 3);
  assert.equal((await call('GET', '/admin/email/deliveries?status=uncertain', employee)).status, 403);
});

// @req FR-21 M4-5 M5-1
test('a manual resend needs an administrator, a reason and fresh authentication, and never repeats', async () => {
  const path = '/admin/email/deliveries/u1/resend';
  assert.equal((await call('POST', path, employee, confirm())).status, 403);
  assert.equal((await call('POST', path, admin, { reason: 'ok?', password: 'wrong-password' })).status, 401);
  assert.equal((await call('POST', path, admin, { password: service.password })).status, 400, 'a reason is required');
  assert.equal((await call('POST', '/admin/email/deliveries/s1/resend', admin, confirm())).status, 409);
  assert.equal((await call('POST', '/admin/email/deliveries/none/resend', admin, confirm())).status, 404);
  assert.equal(
    (await service.c.store.list('email-outbox', demoScope)).filter(m => m.resendOf).length,
    0,
    'refused attempts queue nothing',
  );

  const resent = await call('POST', path, admin, confirm());
  assert.equal(resent.status, 200, JSON.stringify(resent.body));
  assert.notEqual(resent.body.id, 'u1');
  const queued = (await service.c.store.get('email-outbox', resent.body.id, demoScope))!;
  assert.equal(queued.status, 'pending');
  assert.equal(queued.resendOf, 'u1');
  assert.equal(queued.attempts, 0);
  const old = (await service.c.store.get('email-outbox', 'u1', demoScope))!;
  assert.equal(old.status, 'uncertain', 'the uncertain record stays as evidence');
  assert.equal(old.resentAs, resent.body.id);
  const event = (await service.c.store.events(demoScope.workspace)).find(e => e.type === 'email.resent')!;
  assert.equal(event.actorId, 'admin');
  assert.equal(event.data.previousDeliveryId, 'u1');
  assert.equal(event.data.deliveryId, resent.body.id);
  assert.ok(event.data.reason);
  assert.ok(!JSON.stringify(event.data).includes('emp@example.test'), 'the Trail event holds no address');

  assert.equal((await call('POST', path, admin, confirm())).status, 409, 'once only');
  const log = (await call('GET', '/admin/email/deliveries', admin)).body;
  assert.equal(log.find((r: any) => r.id === 'u1').resentAs, resent.body.id);
});

// @req FR-21 M4-5 M5-1
test('a resend is refused when email is off or the recipient domain is no longer allowed', async () => {
  const provider = (await service.c.store.get('email-provider', 'email:provider', demoScope))!;
  await service.c.store.put('email-provider', { ...provider, allowedRecipientDomains: ['other.test'] }, demoScope);
  assert.equal((await call('POST', '/admin/email/deliveries/u2/resend', admin, confirm())).status, 403);
  await service.c.store.put('email-provider', { ...provider, enabled: false }, demoScope);
  assert.equal((await call('POST', '/admin/email/deliveries/u2/resend', admin, confirm())).status, 409);
  await service.c.store.put('email-provider', provider, demoScope);
});
