import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import fc from 'fast-check';
import { TestService } from './harness.ts';
import type { Scope } from '../apps/server/src/store.ts';
import { provision, secretsOf, type Resources, type Side } from './workspace-support.ts';

// Property tests of workspace isolation, against the store and against the HTTP routes with generated ids.
const betaPassword = randomBytes(12).toString('hex');
let service: TestService;
let a: Side, b: Side;
let ra: Resources, rb: Resources;

before(async () => {
  service = await TestService.start();
  const adminA = await service.login('admin');
  await service.enableTestModel(adminA);
  const created = await service.request('POST', '/workspaces', adminA, {
    id: 'beta',
    name: 'Beta workspace',
    adminId: 'beta-admin',
    adminName: 'Beta Administrator',
    adminPassword: betaPassword,
    reason: 'Provision an isolated workspace for tests',
    password: service.password,
  });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const scopeB = await service.c.store.requireScope('beta');
  const employee = service.c.auth.newHuman(
    { id: 'beta-employee', name: 'Beta Employee', role: 'employee', password: betaPassword },
    scopeB,
  );
  await service.c.store.put('user', employee, scopeB);
  const adminB = await service.login('beta-admin', betaPassword);
  await service.enableTestModel(adminB, betaPassword);
  a = {
    name: 'demo',
    admin: adminA,
    employee: await service.login('employee'),
    reviewer: await service.login('reviewer'),
    adminPassword: service.password,
    reviewerPassword: service.password,
    reviewerId: 'reviewer',
  };
  b = {
    name: 'beta',
    admin: adminB,
    employee: await service.login('beta-employee', betaPassword),
    reviewer: adminB,
    adminPassword: betaPassword,
    reviewerPassword: betaPassword,
    reviewerId: 'beta-admin',
  };
  ra = await provision(service, a, 'ALPHA-' + randomBytes(6).toString('hex'));
  rb = await provision(service, b, 'BETA-' + randomBytes(6).toString('hex'));
});
after(() => service.close());

const idOf = fc.stringMatching(/^[a-z0-9]{1,4}$/);
// Few workspaces, tenants and ids, so generated writes collide often.
const scopeOf = fc.record({
  workspace: fc.constantFrom('prop-w1', 'prop-w2'),
  tenant: fc.constantFrom('prop-t1', 'prop-t2'),
});
const everyScope: Scope[] = ['prop-w1', 'prop-w2'].flatMap(workspace =>
  ['prop-t1', 'prop-t2'].map(tenant => ({ workspace, tenant })),
);

// @req INV-01
test('property: a record is visible only inside the workspace and tenant that wrote it', async () => {
  const store = service.c.store;
  let round = 0;
  await fc.assert(
    fc.asyncProperty(fc.array(fc.tuple(scopeOf, idOf), { minLength: 1, maxLength: 12 }), async writes => {
      const prefix = `r${++round}-`; // a fresh id space per run keeps runs independent in one database
      // The first writer of (workspace, id) owns it; a later write from another tenant must not replace it.
      const owner = new Map<string, Scope>();
      for (const [scope, id] of writes) {
        const team = { id: prefix + id, name: scope.tenant, createdAt: '2030-01-01T00:00:00Z', createdBy: 'prop' };
        const key = `${scope.workspace}|${team.id}`;
        const foreign = owner.has(key) && owner.get(key)!.tenant !== scope.tenant;
        // The store refuses the foreign write with 409; it never reports a write it did not make.
        const refused = await store.put('team', team, scope).then(
          () => false,
          (error: { statusCode?: number }) => error.statusCode === 409 || Promise.reject(error),
        );
        assert.equal(refused, foreign, `${team.id} written from ${scope.workspace}/${scope.tenant}`);
        if (!owner.has(key)) owner.set(key, scope);
      }
      for (const scope of everyScope) {
        const visible = [...owner].filter(([, o]) => o.workspace === scope.workspace && o.tenant === scope.tenant);
        const listed = (await store.list('team', scope)).filter(r => r.id.startsWith(prefix));
        assert.deepEqual(listed.map(r => r.id).sort(), visible.map(([key]) => key.split('|')[1]).sort());
        for (const [, id] of writes) {
          const seen = await store.get('team', prefix + id, scope);
          const own = owner.get(`${scope.workspace}|${prefix}${id}`);
          const mine = own?.tenant === scope.tenant;
          assert.equal(seen !== undefined, mine, `${prefix}${id} read from ${scope.workspace}/${scope.tenant}`);
          if (seen) assert.equal(seen.name, scope.tenant, 'a foreign tenant never overwrote the owner');
        }
      }
    }),
    { numRuns: 25 },
  );
});

// @req INV-01
test('property: generated actor, workspace and route combinations never read across workspaces', async () => {
  const tokens = { a: [a.employee, a.admin, a.reviewer], b: [b.employee, b.admin] };
  // Each route names the owner's real resource id, or a generated guess in its place.
  const routes: [(r: Resources) => string, (id: string) => string][] = [
    [r => r.conversationId, id => `/conversations/${id}`],
    [r => r.runId, id => `/runs/${id}`],
    [r => r.runId, id => `/runs/${id}/events`],
    [r => r.runId, id => `/runs/${id}/evidence`],
    [r => r.sourceId, id => `/sources/${id}`],
    [r => r.proposalId, id => `/proposals/${id}`],
    [r => r.commandId, id => `/commands/${id}`],
  ];
  const world = fc.record({
    caller: fc.constantFrom('a', 'b', 'anonymous'),
    pick: fc.nat(2),
    owner: fc.constantFrom('a', 'b'),
    route: fc.nat(routes.length - 1),
    guess: fc.option(idOf, { nil: undefined }),
  });
  await fc.assert(
    fc.asyncProperty(world, async ({ caller, pick, owner, route, guess }) => {
      const resources = owner === 'a' ? ra : rb;
      const [idOfResource, pathOf] = routes[route]!;
      const path = pathOf(guess ?? idOfResource(resources));
      const token = caller === 'anonymous' ? undefined : tokens[caller][pick % tokens[caller].length];
      const response = await service.request('GET', path, token);
      if (caller === 'anonymous') return assert.equal(response.status, 401, path);
      if (caller === owner) return;
      assert.ok([403, 404].includes(response.status), `${path} answered ${response.status}`);
      const body = JSON.stringify(response.body);
      for (const secret of secretsOf(resources)) assert.ok(!body.includes(secret), `${path} leaked ${secret}`);
    }),
    { numRuns: 80 },
  );
});
