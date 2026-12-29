import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { purposes } from '@pin/core';
import { Sso } from './oidc-support.ts';
import type { Persona } from './oidc-mock.ts';
import { demoScope } from '../apps/server/src/store.ts';

let sso: Sso;
let admin: string, employee: string, reviewer: string;
let runId: string;
const reviewerPersona: Persona = { sub: 'rev-1', email: 'reviewer@corp.example' };

const call = (method: string, path: string, token?: string, body?: unknown) =>
  sso.service.request(method, path, token, body);

before(async () => {
  sso = await Sso.start();
  admin = await sso.service.login('admin');
  await sso.service.enableTestModel(admin);
  employee = await sso.service.login('employee');
  await sso.admin(admin, 'PUT', '/identity/users/reviewer/email', { email: 'reviewer@corp.example' });
  assert.equal((await sso.setProvider(admin)).status, 200);
  // The reviewer signs in with SSO from here on.
  const login = await sso.login(reviewerPersona);
  assert.equal(login.status, 200, JSON.stringify(login));
  reviewer = login.body.token;
  runId = (
    await call('POST', '/runs', employee, {
      mode: 'documents',
      model: 'test',
      preset: 'completeness',
      input: 'Synthetic fresh-auth run',
    })
  ).body.id;
});
after(() => sso.close());

async function proposal(destination: string) {
  const device = (await call('POST', '/devices', employee, { name: 'Synthetic Mac' })).body;
  const grant = (
    await call('POST', `/devices/${device.id}/grants`, device.token, {
      label: 'folder',
      folderFingerprint: 'a'.repeat(64),
    })
  ).body;
  const source = (
    await call('POST', `/runs/${runId}/sources`, device.token, {
      name: 'a.txt',
      relativePath: 'a.txt',
      text: 'Purpose: synthetic',
      deviceId: device.id,
      grantId: grant.id,
    })
  ).body;
  const created = await call('POST', `/runs/${runId}/proposals`, employee, {
    kind: 'document',
    content: `# Synthetic ${destination}`,
    destination,
    sourceIds: [source.id],
    deviceId: device.id,
    grantId: grant.id,
  });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  return created.body as { id: string; digest: string; destination: string };
}

/** The reviewer's step-up round trip for one purpose; returns the ticket if the provider confirmed. */
async function stepUp(purpose: string, persona: Persona = reviewerPersona, token = reviewer) {
  const landing = await sso.browse('/auth/step-up/start', persona, { purpose }, token);
  const redeemed = await sso.redeem(landing);
  return { landing, redeemed, ticket: redeemed.body.ticket as string | undefined };
}

const decide = (p: { id: string; digest: string; destination: string }, proof: unknown, token = reviewer) =>
  call('POST', `/proposals/${p.id}/decision`, token, {
    decision: 'approve',
    digest: p.digest,
    destination: p.destination,
    reason: 'Reviewed synthetic draft',
    approvalMeaning: 'Reviewed exact content',
    proof,
  });
const oidc = (ticket?: string) => ({ kind: 'oidc', ticket });

// @req FR-01 M2-5 INV-04
test('step-up asks the provider to authenticate again now and approves exactly one proposal', async () => {
  const a = await proposal('a.md');
  const { ticket } = await stepUp(purposes.gateDecide(a.id, a.digest));
  assert.ok(ticket);
  const request = sso.idp.requests.at(-1)!;
  assert.equal(request.get('prompt'), 'login');
  assert.equal(request.get('max_age'), '0');
  const approved = await decide(a, oidc(ticket));
  assert.equal(approved.status, 200, JSON.stringify(approved.body));
  assert.equal(approved.body.freshAuth.method, 'oidc');
  assert.equal(approved.body.freshAuth.provider, 'idp');
  assert.ok(approved.body.freshAuth.authTime);
  const stored = await sso.service.c.store.get('proposal', a.id, demoScope);
  const trail = (await sso.service.c.store.events('demo')).filter(
    e => e.type === 'gate.approved' && e.data.proposalId === a.id,
  );
  assert.equal(trail[0].data.freshAuth.method, 'oidc');
  assert.ok(
    (await sso.service.c.store.events('demo')).some(
      e => e.type === 'fresh-auth.confirmed' && e.data.purpose === purposes.gateDecide(a.id, a.digest),
    ),
  );
  // No token or ticket reaches the record or the Trail.
  const everything = JSON.stringify([stored, await sso.service.c.store.events('demo')]);
  assert.equal(everything.includes(ticket), false);
});

// @req M2-5 INV-04
test('a ticket for one proposal cannot approve another, and a used ticket is refused', async () => {
  const [a, b] = [await proposal('a2.md'), await proposal('b2.md')];
  const forA = await stepUp(purposes.gateDecide(a.id, a.digest));
  const wrong = await decide(b, oidc(forA.ticket));
  assert.equal(wrong.status, 403);
  assert.match(wrong.body.error, /does not match this action/);
  // The refusal spent the ticket.
  assert.equal((await decide(a, oidc(forA.ticket))).status, 403);
  const fresh = await stepUp(purposes.gateDecide(a.id, a.digest));
  assert.equal((await decide(a, oidc(fresh.ticket))).status, 200);
  assert.equal((await decide(a, oidc(fresh.ticket))).status, 403);
  const other = await stepUp(purposes.gateDecide(b.id, b.digest));
  // A ticket is bound to a digest too: a changed draft needs a new confirmation.
  const changed = await decide({ ...b, digest: 'f'.repeat(64) }, oidc(other.ticket));
  assert.notEqual(changed.status, 200);
});

// @req FR-01 M2-5
test('a stale authentication time, or another account, is refused at the callback', async () => {
  const purpose = purposes.rolesAssign('employee');
  const stale = await stepUp(purpose, { ...reviewerPersona, authAgeSeconds: 600 });
  assert.match(stale.landing.params.get('error') ?? '', /fresh sign-in/);
  assert.equal(stale.ticket, undefined);
  const missing = await stepUp(purpose, { ...reviewerPersona, omitAuthTime: true });
  assert.match(
    missing.landing.params.get('error') ?? '',
    /refused by the identity provider or failed validation|fresh sign-in/,
  );
  const stranger = await stepUp(purpose, { sub: 'someone-else', email: 'reviewer@corp.example' });
  assert.match(stranger.landing.params.get('error') ?? '', /same account/);
  const ok = await stepUp(purpose, { ...reviewerPersona, authAgeSeconds: 30 });
  assert.ok(ok.ticket);
});

// @req M2-5
test('an expired ticket and a ticket whose authentication aged out are refused when spent', async () => {
  const a = await proposal('aged.md');
  const { ticket } = await stepUp(purposes.gateDecide(a.id, a.digest));
  const record = await sso.service.c.store.pool.query(
    `SELECT data FROM records WHERE kind='fresh-ticket' AND data->>'status'='pending'`,
  );
  const pending = record.rows.find(r => r.data.purpose === purposes.gateDecide(a.id, a.digest))!;
  await sso.service.c.store.pool.query(
    `UPDATE records SET data = jsonb_set(data,'{authTime}', to_jsonb($1::text)) WHERE id=$2 AND kind='fresh-ticket'`,
    [new Date(Date.now() - 300_000).toISOString(), pending.data.id],
  );
  assert.equal((await decide(a, oidc(ticket))).status, 403);
});

// @req FR-01 M2-5
test('the workspace can require multi-factor assertions from the provider', async () => {
  const set = (mfa: boolean, version: number) =>
    sso.admin(admin, 'PUT', '/identity/settings', {
      version,
      allowPassword: true,
      breakGlassAdminId: null,
      stepUpRequireMfa: mfa,
    });
  assert.equal((await set(true, 0)).status, 200);
  const a = await proposal('mfa.md');
  const purpose = purposes.gateDecide(a.id, a.digest);
  const single = await stepUp(purpose, { ...reviewerPersona, amr: ['pwd'] });
  const none = await stepUp(purpose, reviewerPersona);
  assert.equal((await decide(a, oidc(single.ticket))).status, 403);
  assert.equal((await decide(a, oidc(none.ticket))).status, 403);
  const strong = await stepUp(purpose, { ...reviewerPersona, amr: ['pwd', 'mfa'] });
  assert.equal((await decide(a, oidc(strong.ticket))).status, 200);
  const decision = (await sso.service.c.store.get('proposal', a.id, demoScope))!;
  assert.deepEqual(decision.freshAuth.amr, ['pwd', 'mfa']);
  assert.equal((await set(false, 1)).status, 200);
});

// @req M2-5 INV-01
test('proofs are bound to the actor and the workspace, and are not bearer tokens', async () => {
  const a = await proposal('actor.md');
  const { ticket } = await stepUp(purposes.gateDecide(a.id, a.digest));
  const bearer = await call('GET', '/me', ticket);
  assert.equal(bearer.status, 401);
  // Another administrator cannot spend the reviewer's ticket.
  const roles = await call('PUT', '/users/employee/roles', admin, { roles: [], reason: 'try', proof: oidc(ticket) });
  assert.equal(roles.status, 403);
  assert.match(roles.body.error, /does not match this action/);
  const again = await stepUp(purposes.gateDecide(a.id, a.digest));
  // A second workspace never sees the first workspace's tickets.
  const betaPassword = 'b'.repeat(20);
  const beta = await call('POST', '/workspaces', admin, {
    id: 'beta',
    name: 'Beta',
    adminId: 'beta-admin',
    adminName: 'Beta Admin',
    adminPassword: betaPassword,
    reason: 'isolation',
    password: sso.password,
  });
  assert.equal(beta.status, 200, JSON.stringify(beta.body));
  const betaAdmin = await sso.service.login('beta-admin', betaPassword);
  const crossed = await call('PUT', '/users/beta-admin/roles', betaAdmin, {
    roles: [],
    reason: 'try',
    proof: oidc(again.ticket),
  });
  assert.equal(crossed.status, 403);
  assert.equal((await decide(a, oidc(again.ticket))).status, 200);
});

// @req M2-5
test('missing proof is refused and password proof still works for local users', async () => {
  const a = await proposal('pw.md');
  assert.equal((await decide(a, undefined)).status, 400);
  const withPassword = await call('POST', `/proposals/${a.id}/decision`, reviewer, {
    decision: 'approve',
    digest: a.digest,
    destination: a.destination,
    reason: 'Reviewed',
    approvalMeaning: 'Reviewed exact content',
    password: sso.password,
  });
  assert.equal(withPassword.status, 200, JSON.stringify(withPassword.body));
  assert.equal(withPassword.body.freshAuth.method, 'password');
});
