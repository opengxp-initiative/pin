process.env.PIN_SCHEDULER = 'off';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { adminBodyDigest, purposes } from '@pin/core';
import { Sso } from './oidc-support.ts';
import type { Persona } from './oidc-mock.ts';

// The web forms confirm with an SSO step-up ticket bound to the exact action. These check the purposes the forms use.
let sso: Sso;
let admin: string, employee: string, reviewer: string, ssoAdmin: string;
const reviewerPersona: Persona = { sub: 'rev-2', email: 'reviewer@corp.example' };
const adminPersona: Persona = { sub: 'adm-2', email: 'admin@corp.example' };
const call = (method: string, path: string, token?: string, body?: unknown) =>
  sso.service.request(method, path, token, body);
const local = (extra: Record<string, unknown> = {}) => ({
  reason: 'Synthetic check',
  password: sso.password,
  ...extra,
});
const oidc = (ticket?: string) => ({ kind: 'oidc', ticket });

before(async () => {
  sso = await Sso.start();
  admin = await sso.service.login('admin');
  await sso.service.enableTestModel(admin);
  employee = await sso.service.login('employee');
  for (const [id, email] of [
    ['reviewer', 'reviewer@corp.example'],
    ['admin', 'admin@corp.example'],
  ])
    await sso.admin(admin, 'PUT', `/identity/users/${id}/email`, { email });
  assert.equal((await sso.setProvider(admin)).status, 200);
  reviewer = (await sso.login(reviewerPersona)).body.token;
  ssoAdmin = (await sso.login(adminPersona)).body.token;
  const limits = await call(
    'PUT',
    '/schedule-settings',
    admin,
    local({
      delegationMaxDays: 90,
      minIntervalMinutes: 60,
      requireIndependentApprovers: false,
      maxConsecutiveFailures: 3,
    }),
  );
  assert.equal(limits.status, 200, JSON.stringify(limits.body));
});
after(() => sso.close());

async function stepUp(purpose: string, persona: Persona, token: string) {
  const landing = await sso.browse('/auth/step-up/start', persona, { purpose }, token);
  return (await sso.redeem(landing)).body.ticket as string | undefined;
}

async function proposedSchedule() {
  const agent = (
    await call(
      'POST',
      '/agents',
      admin,
      local({
        name: 'Synthetic summariser',
        description: 'Summarises synthetic text',
        instructions: 'Answer only with short synthetic summaries.',
        model: 'test',
        mode: 'chat',
        tools: [],
        memory: 'none',
      }),
    )
  ).body;
  await call('POST', `/agents/${agent.id}/decision`, reviewer, local({ decision: 'approve', expectedVersion: 1 }));
  const created = await call(
    'POST',
    '/schedules',
    employee,
    local({
      agentId: agent.id,
      agentVersion: 1,
      input: 'Summarise the synthetic ledger',
      timing: { kind: 'interval', intervalMinutes: 60 },
      timezone: 'Europe/Berlin',
    }),
  );
  assert.equal(created.status, 200, JSON.stringify(created.body));
  return created.body.id as string;
}

const decision = (id: string, proof: unknown) =>
  call('POST', `/schedules/${id}/decision`, reviewer, {
    decision: 'approve',
    expectedVersion: 1,
    reason: 'Reviewed the timetable',
    proof,
  });

// @req M2-5 FR-13
test('a schedule decision ticket works for that schedule and version only', async () => {
  const [a, b] = [await proposedSchedule(), await proposedSchedule()];
  const forA = await stepUp(purposes.scheduleDecide(a, 1), reviewerPersona, reviewer);
  assert.ok(forA);
  const wrong = await decision(b, oidc(forA));
  assert.equal(wrong.status, 403);
  assert.match(wrong.body.error, /does not match this action/);
  // The refusal spent it; a ticket for another version is no better.
  assert.equal((await decision(a, oidc(forA))).status, 403);
  const otherVersion = await stepUp(purposes.scheduleDecide(a, 2), reviewerPersona, reviewer);
  assert.equal((await decision(a, oidc(otherVersion))).status, 403);
  const right = await stepUp(purposes.scheduleDecide(a, 1), reviewerPersona, reviewer);
  const approved = await decision(a, oidc(right));
  assert.equal(approved.status, 200, JSON.stringify(approved.body));
});

// @req M2-5 M5-1
test('an admin budget change ticket works for that method and path only', async () => {
  const change = (proof: unknown) =>
    call('PUT', '/admin/budget-settings', ssoAdmin, {
      resetDay: 2,
      utcOffsetMinutes: 0,
      reason: 'Synthetic reset',
      proof,
    });
  const body = await adminBodyDigest({ resetDay: 2, utcOffsetMinutes: 0 });
  const purpose = purposes.adminChange('PUT', '/api/v1/admin/budget-settings', body);
  const wrongPath = await stepUp(purposes.adminChange('POST', '/api/v1/admin/teams', body), adminPersona, ssoAdmin);
  const refused = await change(oidc(wrongPath));
  assert.equal(refused.status, 403);
  assert.match(refused.body.error, /does not match this action/);
  const unprefixed = await stepUp(purposes.adminChange('PUT', '/admin/budget-settings', body), adminPersona, ssoAdmin);
  assert.equal((await change(oidc(unprefixed))).status, 403);
  const decisionTicket = await stepUp(purposes.scheduleSettings(), adminPersona, ssoAdmin);
  assert.equal((await change(oidc(decisionTicket))).status, 403);
  const ticket = await stepUp(purpose, adminPersona, ssoAdmin);
  const saved = await change(oidc(ticket));
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.equal(saved.body.resetDay, 2);
  assert.equal((await change(oidc(ticket))).status, 403, 'a ticket is single use');
});

// @req M5-1 M2-5
test('policy, API key and webhook changes need a reason, the right password and a ticket for that change', async () => {
  const policy = (await call('GET', '/policy', admin)).body;
  const changes = [
    { method: 'PUT', path: '/policy', body: { ...policy, tools: policy.tools.slice(1) } },
    { method: 'POST', path: '/api-keys', body: { name: 'Synthetic key', scopes: ['runs:read'] } },
    { method: 'POST', path: '/webhooks', body: { destination: 'fixture', events: ['run.completed'] } },
  ];
  const watched = ['policy.updated', 'api-key.created', 'webhook.created'];
  const recorded = async () => (await sso.service.c.store.events('demo')).filter(e => watched.includes(e.type));
  const start = (await recorded()).length;
  for (const { method, path, body } of changes) {
    const send = (token: string, extra: Record<string, unknown>) => call(method, path, token, { ...body, ...extra });
    assert.equal((await send(admin, { password: sso.password })).status, 400, `${path} without a reason`);
    assert.equal((await send(admin, { reason: 'Synthetic', password: 'wrong-password' })).status, 401, path);
    const other = await stepUp(purposes.scheduleSettings(), adminPersona, ssoAdmin);
    const foreign = await send(ssoAdmin, { reason: 'Synthetic', proof: oidc(other) });
    assert.equal(foreign.status, 403, `${path} with a ticket for another purpose`);
    assert.match(foreign.body.error, /does not match this action/);
    const own = await stepUp(
      purposes.adminChange(method, `/api/v1${path}`, await adminBodyDigest(body)),
      adminPersona,
      ssoAdmin,
    );
    const done = await send(ssoAdmin, { reason: 'Synthetic ticketed change', proof: oidc(own) });
    assert.equal(done.status, 200, JSON.stringify(done.body));
  }
  const added = (await recorded()).slice(start);
  assert.deepEqual(
    added.map(e => e.type).sort(),
    [...watched].sort(),
    'only the three accepted changes reached the Trail',
  );
  assert.ok(added.every(e => e.data.reason === 'Synthetic ticketed change'));
});
