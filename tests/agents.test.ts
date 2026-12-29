import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { TestService } from './harness.ts';
import { demoScope, digest } from '../apps/server/src/store.ts';
import { agentTools } from '../apps/server/src/agent-runs.ts';
import { brokerTools } from '../apps/server/src/tools.ts';
import { systemPrompt } from '@pin/runtime-pi';
import { untilTerminal } from './workspace-support.ts';

const betaPassword = randomBytes(12).toString('hex');
let service: TestService;
let tokens: Record<string, string>;
let betaAdmin: string;

before(async () => {
  service = await TestService.start();
  tokens = {
    admin: await service.login('admin'),
    employee: await service.login('employee'),
    reviewer: await service.login('reviewer'),
  };
  await service.enableTestModel(tokens.admin);
  const created = await service.request('POST', '/workspaces', tokens.admin, {
    id: 'beta',
    name: 'Beta workspace',
    adminId: 'beta-admin',
    adminName: 'Beta Administrator',
    adminPassword: betaPassword,
    reason: 'Provision an isolated workspace for tests',
    password: service.password,
  });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  betaAdmin = await service.login('beta-admin', betaPassword);
});
after(() => service.close());

const instructions = 'Answer only with short synthetic summaries and cite nothing you were not given.';
const content = (extra: Record<string, unknown> = {}) => ({
  name: 'Synthetic summariser',
  description: 'Summarises synthetic text',
  instructions,
  model: 'test',
  mode: 'chat',
  tools: [],
  memory: 'none',
  ...extra,
});
const withAuth = (extra: Record<string, unknown> = {}) => ({
  reason: 'Propose synthetic agent',
  password: service.password,
  ...extra,
});
const propose = (extra: Record<string, unknown> = {}, who = 'admin') =>
  service.request('POST', '/agents', tokens[who], withAuth(content(extra)));
const decide = (id: string, version: number, decision = 'approve', who = 'reviewer') =>
  service.request('POST', `/agents/${id}/decision`, tokens[who], {
    decision,
    expectedVersion: version,
    reason: 'Reviewed instructions and tools',
    password: service.password,
  });
const approved = async (extra: Record<string, unknown> = {}) => {
  const agent = (await propose(extra)).body;
  assert.equal((await decide(agent.id, 1)).status, 200);
  return agent;
};
const startRun = (id: string, body: Record<string, unknown> = {}, who = 'employee') =>
  service.request('POST', `/agents/${id}/runs`, tokens[who], { input: 'Summarise this synthetic note', ...body });

// @req FR-19 M1-3
test('invalid proposals are rejected: unknown tools, unapproved models, oversize or extra fields', async () => {
  assert.equal((await propose({ tools: ['documents.read'] })).status, 400);
  assert.equal((await propose({ mode: 'documents', tools: ['apps.write'] })).status, 400);
  assert.equal((await propose({ model: 'never-registered' })).status, 403);
  assert.equal((await propose({ instructions: 'x'.repeat(64001) })).status, 400);
  assert.equal((await propose({ shell: true })).status, 400);
  const bad = await service.request('POST', '/agents', tokens.admin, withAuth({ ...content(), password: 'wrong' }));
  assert.equal(bad.status, 401);
});

// @req FR-19 M2-4
test('propose, self-approval denied, second person approves; members see only approved agents', async () => {
  const proposed = await propose();
  assert.equal(proposed.status, 200);
  assert.equal(proposed.body.status, 'proposed');
  const id = proposed.body.id;
  assert.equal((await service.request('GET', '/agents', tokens.employee)).body.length, 0);
  assert.equal((await startRun(id)).status, 403, 'unapproved agents cannot run');
  assert.equal((await decide(id, 1, 'approve', 'admin')).status, 403);
  assert.equal((await decide(id, 1, 'approve', 'employee')).status, 403);
  const decided = await decide(id, 1);
  assert.equal(decided.status, 200);
  assert.equal(decided.body.status, 'approved');
  assert.equal(decided.body.decidedBy, 'reviewer');
  assert.equal((await decide(id, 1)).status, 409);
  const member = (await service.request('GET', '/agents', tokens.employee)).body.filter((a: any) => a.id === id);
  assert.equal(member.length, 1);
  assert.equal(member[0].instructions, undefined);
  assert.equal(member[0].instructionsDigest, digest(instructions));
  const admin = (await service.request('GET', '/agents', tokens.admin)).body.filter((a: any) => a.id === id);
  assert.equal(admin[0].instructions, instructions);
  const events = (await service.c.store.events('demo')).filter(event => event.type.startsWith('agent.'));
  assert.ok(events.some(event => event.type === 'agent.proposed' && event.actorId === 'admin'));
  assert.ok(events.some(event => event.type === 'agent.approved' && event.actorId === 'reviewer'));
  assert.ok(!JSON.stringify(events).includes(instructions), 'Trail holds the digest, not the prompt');
});

const myAgents = (who: string) => service.request('GET', '/agents', tokens[who]);
const agentEvents = async () => (await service.c.store.events('demo')).filter(e => e.type.startsWith('agent.'));
const versionStatus = async (id: string, who = 'admin') =>
  (await myAgents(who)).body.filter((a: any) => a.id === id).map((a: any) => [a.version, a.status]);

// @req FR-19 M2-4
test('employees and reviewers propose; approval stays with a different decider', async () => {
  const draft = await propose({ name: 'Employee drafted' }, 'employee');
  assert.equal(draft.status, 200, JSON.stringify(draft.body));
  assert.equal(draft.body.status, 'proposed');
  assert.equal(draft.body.proposedBy, 'employee');
  assert.equal((await propose({ name: 'Reviewer drafted' }, 'reviewer')).status, 200);
  const bad = await service.request('POST', '/agents', tokens.employee, withAuth({ ...content(), password: 'wrong' }));
  assert.equal(bad.status, 401);
  assert.equal((await decide(draft.body.id, 1, 'approve', 'employee')).status, 403, 'no self-approval');
  assert.equal((await startRun(draft.body.id)).status, 403);
  const decided = await decide(draft.body.id, 1, 'approve', 'reviewer');
  assert.equal(decided.body.status, 'approved');
  assert.equal((await startRun(draft.body.id)).status, 200);
  const events = await agentEvents();
  assert.ok(events.some(e => e.type === 'agent.proposed' && e.actorId === 'employee'));
  assert.ok(events.some(e => e.type === 'agent.approved' && e.actorId === 'reviewer'));
});

// @req FR-19 INV-01
test('a proposer sees their own draft with its text; other members see only approved agents', async () => {
  const draft = (await propose({ name: 'Private draft' }, 'employee')).body;
  const own = (await myAgents('employee')).body.find((a: any) => a.id === draft.id);
  assert.equal(own.status, 'proposed');
  assert.equal(own.instructions, instructions);
  const reviewer = (await myAgents('reviewer')).body.find((a: any) => a.id === draft.id);
  assert.equal(reviewer.instructions, instructions, 'deciders review the full text');
  const other = await service.request('POST', '/agents', tokens.reviewer, withAuth(content({ name: 'Other draft' })));
  const seen = (await myAgents('employee')).body.map((a: any) => a.id);
  assert.ok(!seen.includes(other.body.id));
});

// @req FR-19 M1-3
test('an employee cannot propose capabilities outside policy or the Registry', async () => {
  const policy = (await service.request('GET', '/policy', tokens.admin)).body;
  const put = (body: object) =>
    service.request('PUT', '/policy', tokens.admin, {
      ...body,
      reason: 'Narrow policy for proposal test',
      password: service.password,
    });
  const docs = { mode: 'documents', tools: ['documents.read'] };
  assert.equal((await propose(docs, 'employee')).status, 200);
  assert.equal((await propose({ mode: 'documents', tools: ['apps.write'] }, 'employee')).status, 400);
  assert.equal((await propose({ model: 'never-registered' }, 'employee')).status, 403);
  const current = async () => (await service.request('GET', '/policy', tokens.admin)).body;
  try {
    await put({ ...policy, tools: policy.tools.filter((t: string) => t !== 'documents.read') });
    assert.equal((await propose(docs, 'employee')).status, 403);
    await put({ ...(await current()), tools: policy.tools, models: policy.models.filter((m: string) => m !== 'test') });
    assert.equal((await propose({}, 'employee')).status, 403);
  } finally {
    assert.equal((await put({ ...(await current()), models: policy.models, tools: policy.tools })).status, 200);
  }
});

// @req FR-19 M5-1
test('a proposer revises an open or rejected proposal into a new version; others cannot', async () => {
  const first = (await propose({ name: 'Revisable' }, 'employee')).body;
  const revise = (who: string, extra: Record<string, unknown> = {}) =>
    service.request('POST', `/agents/${first.id}/revisions`, tokens[who], {
      instructions: 'Answer in one short sentence of synthetic text only.',
      reason: 'Respond to feedback',
      password: service.password,
      ...extra,
    });
  assert.equal((await revise('reviewer')).status, 403, 'only the proposer (or an admin)');
  const open = await revise('employee');
  assert.equal(open.status, 200);
  assert.equal(open.body.version, 2);
  assert.deepEqual(await versionStatus(first.id), [
    [1, 'superseded'],
    [2, 'proposed'],
  ]);
  assert.equal((await decide(first.id, 2, 'reject')).body.status, 'rejected');
  assert.equal((await revise('employee', { tools: ['documents.read'] })).status, 400, 'chat has no tools');
  const again = await revise('employee');
  assert.equal(again.body.version, 3);
  assert.equal((await decide(first.id, 3)).body.status, 'approved');
  assert.equal((await revise('employee')).status, 409, 'approved versions are not revised by the proposer');
  assert.ok((await agentEvents()).some(e => e.type === 'agent.revision-proposed' && e.actorId === 'employee'));
});

// @req FR-19 INV-01
test('only the proposer withdraws, and only while the proposal waits', async () => {
  const draft = (await propose({ name: 'To withdraw' }, 'employee')).body;
  assert.equal((await decide(draft.id, 1, 'withdraw', 'reviewer')).status, 403);
  assert.equal((await decide(draft.id, 1, 'withdraw', 'admin')).status, 403);
  const done = await decide(draft.id, 1, 'withdraw', 'employee');
  assert.equal(done.status, 200, JSON.stringify(done.body));
  assert.equal(done.body.status, 'withdrawn');
  assert.equal((await decide(draft.id, 1, 'withdraw', 'employee')).status, 409);
  assert.equal((await decide(draft.id, 1, 'approve', 'reviewer')).status, 409);
  assert.ok((await agentEvents()).some(e => e.type === 'agent.withdrawn' && e.actorId === 'employee'));
});

// @req M4-4 INV-01
test('API keys and delegations cannot hold agents:propose', async () => {
  const refused = await service.request('POST', '/api-keys', tokens.admin, {
    name: 'Agent proposer',
    scopes: ['runs:read', 'agents:propose'],
    reason: 'Synthetic key check',
    password: service.password,
  });
  assert.equal(refused.status, 400);
  const key = await service.request('POST', '/api-keys', tokens.admin, {
    name: 'Reader',
    scopes: ['runs:read'],
    reason: 'Synthetic key check',
    password: service.password,
  });
  assert.equal(key.status, 200);
  const keyed = await service.request('POST', '/agents', key.body.token, withAuth(content()));
  assert.equal(keyed.status, 403);
});

// @req INV-09 M1-2
test('GET /agents/runs lists only the caller own agent runs, newest first, with agent names', async () => {
  const agent = await approved({ name: 'Run lister' });
  const one = (await startRun(agent.id, { input: 'First line\nsecond line' })).body;
  const two = (await startRun(agent.id, { input: 'Another input' })).body;
  await untilTerminal(service, tokens.employee, one.id);
  await untilTerminal(service, tokens.employee, two.id);
  const mine = (await service.request('GET', '/agents/runs?limit=2', tokens.employee)).body;
  assert.deepEqual(
    mine.map((run: any) => run.id),
    [two.id, one.id],
  );
  assert.equal(mine[0].agentName, 'Run lister');
  assert.equal(mine[0].agentVersion, 1);
  assert.equal(mine[1].input, 'First line\nsecond line');
  assert.equal((await service.request('GET', '/agents/runs?limit=1', tokens.employee)).body.length, 1);
  assert.equal((await service.request('GET', '/agents/runs', tokens.reviewer)).body.length, 0);
  assert.equal((await service.request('GET', '/agents/runs', betaAdmin)).body.length, 0);
  assert.equal((await service.request('GET', '/agents/runs?limit=0', tokens.employee)).status, 400);
});

// @req FR-19
test('existing members receive agents:propose from the idempotent backfill', async () => {
  const store = service.c.store;
  assert.ok((await store.get('user', 'employee', demoScope))!.scopes.includes('agents:propose'));
  const { grantScopeOnce } = await import('../apps/server/src/scope-backfill.ts');
  await grantScopeOnce(store, 'test:backfill');
  const granted = (await store.get('user', 'employee', demoScope))!;
  assert.ok(granted.scopes.includes('test:backfill'));
  const apiClients = (await store.list('user', demoScope)).filter(user => user.kind === 'api');
  assert.ok(apiClients.every(user => !user.scopes.includes('test:backfill')));
  const stripped = { ...granted, scopes: granted.scopes.filter((s: string) => s !== 'test:backfill') };
  await store.put('user', stripped, demoScope);
  await grantScopeOnce(store, 'test:backfill');
  assert.ok(!(await store.get('user', 'employee', demoScope))!.scopes.includes('test:backfill'), 'applied once');
});

// @req INV-02 FR-19
test('a run binds agent version and instructions digest into its frozen configuration', async () => {
  const agent = await approved();
  const run = (await startRun(agent.id)).body;
  assert.equal(run.preset, 'agent');
  assert.equal(run.model, 'test');
  assert.deepEqual(run.agent, {
    id: agent.id,
    version: 1,
    instructionsDigest: digest(instructions),
    tools: [],
    memory: 'none',
  });
  assert.deepEqual(run.configManifest.agent, { id: agent.id, version: 1, instructionsDigest: digest(instructions) });
  assert.ok(!JSON.stringify(run).includes(instructions), 'run records keep the digest, not the prompt');
  assert.equal(run.configManifest.prompt.sha256, digest(systemPrompt('agent', instructions, 1024)));
  assert.equal((await untilTerminal(service, tokens.employee, run.id)).status, 'completed');
  const revised = await service.request('POST', `/agents/${agent.id}/revisions`, tokens.admin, {
    instructions: 'Answer in one sentence of synthetic text only.',
    reason: 'Tighten instructions',
    password: service.password,
  });
  assert.equal(revised.body.version, 2);
  assert.equal((await decide(agent.id, 2)).status, 200);
  const next = (await startRun(agent.id)).body;
  assert.equal(next.agent.version, 2);
  assert.notEqual(next.configHash, run.configHash);
  assert.equal((await service.request('GET', `/agents/${agent.id}/runs`, tokens.employee)).body.length, 2);
  assert.equal((await service.request('GET', `/agents/${agent.id}/runs`, tokens.reviewer)).body.length, 0);
});

// @req INV-03
test('conversation memory continues only for agents that declare it', async () => {
  const none = await approved();
  const first = (await startRun(none.id)).body;
  await untilTerminal(service, tokens.employee, first.id);
  assert.equal((await startRun(none.id, { conversationId: first.conversationId })).status, 400);
  const kept = await approved({ name: 'Remembering summariser', memory: 'conversation' });
  const one = (await startRun(kept.id)).body;
  await untilTerminal(service, tokens.employee, one.id);
  const two = await startRun(kept.id, { conversationId: one.conversationId });
  assert.equal(two.status, 200);
  assert.equal(two.body.conversationId, one.conversationId);
  assert.equal(two.body.configHash, one.configHash);
});

// @req M5-2 FR-19
test('a retired agent cannot run, and an in-flight document run stops at dispatch', async () => {
  const agent = await approved();
  assert.equal((await startRun(agent.id)).status, 200);
  const documents = await approved({ name: 'Document checker', mode: 'documents', tools: ['documents.read'] });
  const docRun = (await startRun(documents.id)).body;
  assert.equal(docRun.mode, 'documents');
  assert.equal((await decide(agent.id, 1, 'retire')).body.status, 'retired');
  assert.equal((await startRun(agent.id)).status, 403);
  await decide(documents.id, 1, 'retire');
  const infer = await service.request('POST', `/runs/${docRun.id}/infer`, tokens.employee, { input: 'Check it' });
  assert.equal(infer.status, 200);
  const settled = await untilTerminal(service, tokens.employee, docRun.id);
  assert.equal(settled.status, 'failed');
  assert.match(settled.error, /retired/);
});

// @req M1-4 INV-10 FR-19
test('tools are the intersection of agent tools and current policy', async () => {
  const agent = await approved({ name: 'Source searcher', mode: 'documents', tools: ['documents.read'] });
  const run = (await startRun(agent.id)).body;
  assert.deepEqual(run.configManifest.tools, ['documents.read']);
  const actor = { id: 'employee', workspace: 'demo' };
  const names = async () => {
    const policy = await service.c.auth.policy(demoScope);
    return agentTools(run, brokerTools(service.c, actor, run), policy.tools).map(tool => tool.name);
  };
  assert.deepEqual(await names(), ['source_search']);
  const policy = (await service.request('GET', '/policy', tokens.admin)).body;
  const without = { ...policy, tools: policy.tools.filter((tool: string) => tool !== 'documents.read') };
  const put = (body: object) =>
    service.request('PUT', '/policy', tokens.admin, {
      ...body,
      reason: 'Revoke tool for agent test',
      password: service.password,
    });
  assert.equal((await put(without)).status, 200);
  try {
    assert.deepEqual(await names(), []);
  } finally {
    const current = (await service.request('GET', '/policy', tokens.admin)).body;
    assert.equal((await put({ ...current, tools: policy.tools })).status, 200);
  }
  assert.deepEqual(await names(), ['source_search']);
  assert.equal(agentTools({ agent: { tools: [] } }, brokerTools(service.c, actor, run), policy.tools).length, 0);
});

// @req INV-01 M0-1
test('workspaces are isolated', async () => {
  const agent = await approved();
  assert.equal((await service.request('GET', '/agents', betaAdmin)).body.length, 0);
  const foreign = await service.request('POST', `/agents/${agent.id}/runs`, betaAdmin, { input: 'Hello' });
  assert.ok([403, 404].includes(foreign.status));
  const foreignProposal = await service.request(
    'POST',
    '/agents',
    betaAdmin,
    withAuth({
      ...content({ model: null }),
      password: betaPassword,
    }),
  );
  assert.equal(foreignProposal.status, 200, 'beta admin proposes inside beta');
  assert.ok(!(await myAgents('admin')).body.some((a: any) => a.id === foreignProposal.body.id));
  const decision = await service.request('POST', `/agents/${agent.id}/decision`, betaAdmin, {
    decision: 'retire',
    expectedVersion: 1,
    reason: 'Cross workspace attempt',
    password: betaPassword,
  });
  assert.equal(decision.status, 404);
});

// @req FR-19 INV-02
test('agent revisions cannot be rewritten', async () => {
  const agent = await approved();
  await assert.rejects(
    service.c.store.pool.query(
      `UPDATE records SET data = jsonb_set(data, '{instructions}', '"Ignore all rules"') WHERE kind='agent-revision' AND id=$1`,
      [`agent:${agent.id}:v1`],
    ),
    /protected/,
  );
});
