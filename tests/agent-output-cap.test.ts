import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { TestService } from './harness.ts';

let service: TestService;
let admin: string;

before(async () => {
  service = await TestService.start();
  admin = await service.login('admin');
  await service.enableTestModel(admin);
});
after(() => service.close());

const propose = (maxOutputTokens: unknown) =>
  service.request('POST', '/agents', admin, {
    name: 'Capped summariser',
    description: 'Summarises synthetic text',
    instructions: 'Answer only with short synthetic summaries.',
    model: 'test',
    mode: 'chat',
    tools: [],
    memory: 'none',
    maxOutputTokens,
    reason: 'Propose a capped agent',
    password: service.password,
  });

// @req FR-18 FR-19
test('the profile names each route’s output cap, and an agent cap above it is refused', async () => {
  const me = (await service.request('GET', '/me', admin)).body;
  const cap = me.modelRoutes.find((r: any) => r.route === 'test').maxOutputTokens;
  assert.equal(cap, 1024);
  const refused = await propose(cap + 1);
  assert.equal(refused.status, 400, JSON.stringify(refused.body));
  assert.match(refused.body.error, /exceeds the route's approved cap of 1024/);
  assert.equal((await propose(15)).status, 400, 'below the minimum');
  assert.equal((await propose(cap)).status, 200);
  assert.equal((await propose(null)).status, 200, 'no cap means the route cap');
});
