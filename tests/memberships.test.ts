import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { Memberships } from './membership-support.ts';
import { untilTerminal } from './workspace-support.ts';

let w: Memberships;
const denied = (status: number) => status === 403 || status === 404;

before(async () => {
  w = await Memberships.start();
});
after(() => w.close());

// @req FR-29 INV-01
test('an administrator adds a person of the tenant to their own workspace only, with reason and fresh authentication', async () => {
  const added = (await w.call('GET', '/admin/members', w.adminB)).body.find((m: any) => m.id === 'alice@beta');
  assert.deepEqual(
    { role: added.role, home: added.home, personId: added.personId, homeWorkspace: added.homeWorkspace },
    { role: 'reviewer', home: false, personId: 'alice', homeWorkspace: 'demo' },
  );
  const [event] = await w.events('beta', 'membership.added');
  assert.equal(event.actorId, 'beta-admin');
  assert.equal(event.data.personId, 'alice');
  assert.equal(event.data.reason, 'Synthetic membership for tests');
  assert.equal((await w.events('demo', 'membership.added')).length, 0, 'the home workspace Trail is not written');

  await w.person('bob');
  const body = { username: 'bob', role: 'employee', reason: 'Synthetic', password: w.betaPassword };
  const employee = await w.service.login('alice');
  assert.equal((await w.call('POST', '/admin/members', employee, body)).status, 403, 'employees cannot add');
  assert.equal((await w.call('POST', '/admin/members', w.adminB, { ...body, password: 'wrong' })).status, 401);
  assert.equal((await w.call('POST', '/admin/members', w.adminB, { ...body, reason: undefined })).status, 400);
  // No route names a workspace: a body naming another one is refused outright.
  assert.equal((await w.call('POST', '/admin/members', w.adminB, { ...body, workspace: 'demo' })).status, 400);
  assert.equal((await w.call('POST', '/admin/members', w.adminB, { ...body, username: 'nobody' })).status, 404);
  assert.equal((await w.addToBeta('alice')).status, 409, 'already a member');
  assert.equal((await w.addToBeta('beta-admin')).status, 409, 'home members are already members');
  assert.equal((await w.addToBeta('alice@beta')).status, 404, 'a membership is not a person');
  // A person of another tenant is invisible, with the same answer as an unknown username.
  const other = { workspace: 'other-ws', tenant: 'other-org' };
  await w.service.c.store.put('workspace', { id: 'other-ws', tenant: 'other-org', name: 'Other' }, other);
  await w.person('outsider', other);
  const outsider = await w.addToBeta('outsider');
  assert.equal(outsider.status, 404);
  assert.equal(outsider.body.error, (await w.addToBeta('nobody')).body.error);
});

// @req FR-29 INV-01 M5-3
test('a people-area holder adds members but never a full administrator', async () => {
  const holder = await w.person('bea', w.betaScope);
  await w.service.c.store.put('user', { ...holder, adminAreas: ['people'] }, w.betaScope);
  await w.person('carol');
  const bea = await w.service.login('bea');
  const body = { username: 'carol', reason: 'Synthetic', password: w.password };
  const asAdmin = await w.call('POST', '/admin/members', bea, { ...body, role: 'admin' });
  assert.equal(asAdmin.status, 403, JSON.stringify(asAdmin.body));
  assert.equal(await w.service.c.store.get('user', 'carol@beta', w.betaScope), undefined);
  assert.equal((await w.call('POST', '/admin/members', bea, { ...body, role: 'employee' })).status, 200);
  // A full administrator still can.
  await w.person('dave');
  assert.equal((await w.addToBeta('dave', 'admin')).status, 200);
});

// @req FR-29 INV-01
test('GET /me/workspaces lists only the caller’s own memberships, and only for a person', async () => {
  const alice = await w.service.login('alice');
  const mine = (await w.call('GET', '/me/workspaces', alice)).body;
  assert.equal(mine.current, 'demo');
  assert.deepEqual(
    mine.workspaces.map((m: any) => [m.id, m.name, m.role, m.current]),
    [
      ['beta', 'Beta workspace', 'reviewer', false],
      ['demo', 'Demo workspace', 'employee', true],
    ],
  );
  const reviewer = await w.service.login('reviewer');
  assert.deepEqual(
    (await w.call('GET', '/me/workspaces', reviewer)).body.workspaces.map((m: any) => m.id),
    ['demo'],
  );
  const key = await w.call('POST', '/api-keys', w.adminA, {
    name: 'Membership probe',
    scopes: ['runs:read'],
    reason: 'Synthetic key',
    password: w.password,
  });
  assert.equal((await w.call('GET', '/me/workspaces', key.body.token)).status, 403);
});

// @req FR-29 INV-01
test('a member of A and B switches and sees only B; the A token is revoked and never reads B', async () => {
  const inA = await w.service.login('alice');
  const runA = (
    await w.call('POST', '/runs', inA, { mode: 'chat', model: 'test', preset: 'general', input: 'ALPHA-ONLY' })
  ).body;
  await untilTerminal(w.service, inA, runA.id);
  const runB = (
    await w.call('POST', '/runs', w.adminB, { mode: 'chat', model: 'test', preset: 'general', input: 'BETA-ADMIN' })
  ).body;
  assert.ok(denied((await w.call('GET', `/runs/${runB.id}`, inA)).status), 'an A token cannot read a B run');

  const switched = await w.switchTo(inA, 'beta');
  assert.equal(switched.status, 200, JSON.stringify(switched.body));
  const inB = switched.body.token as string;
  assert.notEqual(inB, inA);
  assert.equal(switched.body.actor.id, 'alice@beta');
  assert.equal(switched.body.actor.workspace, 'beta');
  assert.equal((await w.call('GET', '/me', inA)).status, 401, 'the old session is revoked');
  const me = (await w.call('GET', '/me', inB)).body;
  assert.equal(me.actor.workspace, 'beta');
  assert.equal(me.actor.personId, 'alice');
  assert.equal(me.actor.role, 'reviewer');

  assert.ok(denied((await w.call('GET', `/runs/${runA.id}`, inB)).status), 'B session cannot read A runs');
  const conversations = (await w.call('GET', '/conversations', inB)).body;
  assert.ok(!JSON.stringify(conversations).includes('ALPHA-ONLY'));
  const trail = (await w.call('GET', '/trail', inB)).body;
  assert.ok(!JSON.stringify(trail).includes(runA.id), 'B Trail holds nothing of A');

  // Both Trails record the switch; the new credential keeps the original sign-in time.
  const left = (await w.events('demo', 'auth.workspace-switched')).at(-1)!;
  const entered = (await w.events('beta', 'auth.workspace-switched')).at(-1)!;
  assert.deepEqual([left.actorId, left.data.to], ['alice', 'beta']);
  assert.deepEqual([entered.actorId, entered.data.from], ['alice@beta', 'demo']);
  const before = (await w.credential(inA))!.data;
  const after = (await w.credential(inB))!.data;
  assert.equal(before.revokedReason, 'workspace-switch');
  assert.equal(after.issuedAt, before.issuedAt, 'switching never extends the absolute lifetime');
  assert.ok(after.expiresAt <= before.expiresAt);
  assert.deepEqual([after.signedInWorkspace, after.switchedFrom], ['demo', 'demo']);

  const back = await w.switchTo(inB, 'demo');
  assert.equal(back.status, 200);
  assert.equal(back.body.actor.id, 'alice');
  assert.equal((await w.call('GET', `/runs/${runA.id}`, back.body.token)).status, 200);
  assert.equal((await w.call('GET', '/me', inB)).status, 401);
});

// @req FR-29 INV-01
test('switching is refused outside the caller’s memberships, for non-session credentials and against SSO-only rules', async () => {
  const reviewer = await w.service.login('reviewer');
  const notMember = await w.switchTo(reviewer, 'beta');
  assert.equal(notMember.status, 403);
  const unknown = await w.switchTo(reviewer, 'nowhere');
  assert.equal(unknown.status, 403);
  assert.equal(unknown.body.error, notMember.body.error, 'unknown and foreign workspaces answer alike');
  assert.equal((await w.switchTo(reviewer, 'other-ws')).status, 403, 'another tenant is never reachable');
  assert.equal((await w.call('GET', '/me', reviewer)).status, 200, 'a refused switch keeps the session');
  assert.equal((await w.switchTo(reviewer, 'demo')).status, 409);

  const device = (await w.call('POST', '/devices', await w.service.login('alice'), { name: 'Synthetic Mac' })).body;
  assert.equal((await w.switchTo(device.token, 'beta')).status, 403, 'device credentials cannot switch');

  // Beta turns password sign-in off: a password session may not enter it.
  const store = w.service.c.store;
  const settings = {
    id: 'identity',
    version: 1,
    allowPassword: false,
    breakGlassAdminId: 'beta-admin',
    stepUpRequireMfa: false,
  };
  await store.put('identity-settings', settings, w.betaScope);
  try {
    const refused = await w.switchTo(await w.service.login('alice'), 'beta');
    assert.equal(refused.status, 403);
    assert.match(refused.body.error, /organization account/);
  } finally {
    await store.put('identity-settings', { ...settings, version: 2, allowPassword: true }, w.betaScope);
  }
});

// @req FR-29 INV-01
test('a browser session switches by cookie: a new HttpOnly cookie, the old one revoked', async () => {
  const browser = { 'x-pin-csrf': '1', origin: 'http://localhost:80', 'x-pin-session': 'cookie' };
  const inject = async (method: string, path: string, headers: Record<string, string>, body?: unknown) => {
    const r = await w.service.app.inject({
      method: method as any,
      url: '/api/v1' + path,
      headers,
      payload: body as any,
    });
    return { status: r.statusCode, body: r.body ? r.json() : undefined, cookie: String(r.headers['set-cookie'] ?? '') };
  };
  const login = await inject('POST', '/auth/login', browser, { username: 'alice', password: w.password });
  const old = login.cookie.split(';')[0];
  const csrfless = await inject('POST', '/auth/switch-workspace', { cookie: old }, { workspace: 'beta' });
  assert.equal(csrfless.status, 403, 'a cookie switch needs the CSRF header');
  const switched = await inject('POST', '/auth/switch-workspace', { ...browser, cookie: old }, { workspace: 'beta' });
  assert.equal(switched.status, 200, JSON.stringify(switched.body));
  assert.equal(switched.body.token, undefined);
  assert.match(switched.cookie, /^pin_session=[A-Za-z0-9_-]{43};.*HttpOnly/);
  const fresh = switched.cookie.split(';')[0];
  assert.notEqual(fresh, old);
  assert.equal((await inject('GET', '/me', { cookie: old })).status, 401);
  assert.equal((await inject('GET', '/me', { cookie: fresh })).body.actor.workspace, 'beta');
});

// @req FR-29 INV-01
test('duty roles, teams and budgets are per workspace', async () => {
  const roles = await w.call('PUT', '/users/alice@beta/roles', w.adminB, {
    roles: ['qa'],
    reason: 'QA duty in beta only',
    password: w.betaPassword,
  });
  assert.equal(roles.status, 200, JSON.stringify(roles.body));
  assert.equal(
    (await w.call('PUT', '/users/alice/roles', w.adminB, { roles: ['qa'], reason: 'Cross', password: w.betaPassword }))
      .status,
    404,
    "beta's administrator cannot touch alice's demo record",
  );
  const inA = await w.service.login('alice');
  assert.deepEqual((await w.call('GET', '/me', inA)).body.actor.roles, []);
  const inB = (await w.switchTo(inA, 'beta')).body.token;
  assert.deepEqual((await w.call('GET', '/me', inB)).body.actor.roles, ['qa']);

  const team = (
    await w.call('POST', '/admin/teams', w.adminB, { name: 'Beta QA', reason: 'Team', password: w.betaPassword })
  ).body;
  const assign = (userId: string) =>
    w.call('PUT', `/admin/members/${userId}/teams`, w.adminB, {
      teamIds: [team.id],
      reason: 'Join beta QA',
      password: w.betaPassword,
    });
  assert.equal((await assign('alice@beta')).status, 200);
  assert.equal((await assign('alice')).status, 404, "teams hold this workspace's members only");
  assert.deepEqual(
    (await w.call('GET', '/admin/teams', w.adminA)).body.flatMap((t: any) => t.memberIds),
    [],
  );

  const cap = await w.call('PUT', '/admin/budgets/user/alice@beta', w.adminB, {
    capUsd: 0.25,
    reason: 'Beta cap for alice',
    password: w.betaPassword,
  });
  assert.equal(cap.status, 200, JSON.stringify(cap.body));
  const budgetB = (await w.call('GET', '/me/budget', inB)).body;
  const inA2 = await w.service.login('alice');
  const budgetA = (await w.call('GET', '/me/budget', inA2)).body;
  assert.match(JSON.stringify(budgetB), /0\.25/);
  assert.doesNotMatch(JSON.stringify(budgetA), /0\.25/);
});

// @req FR-29 INV-01
test('identity links stay on the home record; fresh authentication in B uses the person’s own password', async () => {
  const invite = await w.call('POST', '/identity/invites', w.adminB, {
    userId: 'alice@beta',
    reason: 'Link SSO',
    password: w.betaPassword,
  });
  assert.equal(invite.status, 409);
  const email = await w.call('PUT', '/identity/users/alice@beta/email', w.adminB, {
    email: 'alice@example.test',
    reason: 'Set email',
    password: w.betaPassword,
  });
  assert.equal(email.status, 409);
  const login = await w.call('POST', '/auth/login', undefined, { username: 'alice@beta', password: w.password });
  assert.equal(login.status, 401, 'a membership is not a login');

  const inB = (await w.switchTo(await w.service.login('alice'), 'beta')).body.token;
  const me = (await w.call('GET', '/me', inB)).body;
  assert.equal(me.signIn.passwordConfirm, true, 'the person can confirm with their password');
  const member = { id: 'alice@beta', workspace: 'beta', tenant: w.betaScope.tenant };
  const proof = (password: string) => ({ kind: 'password' as const, password });
  const fresh = await w.service.c.auth.requireFreshAuth(member, proof(w.password), 'synthetic');
  assert.equal(fresh.method, 'password');
  await assert.rejects(w.service.c.auth.requireFreshAuth(member, proof(w.betaPassword), 'synthetic'), {
    statusCode: 401,
  });
});
