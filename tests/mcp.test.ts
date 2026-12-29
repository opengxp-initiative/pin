import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { TestService } from './harness.ts';
import { untilTerminal } from './workspace-support.ts';

const betaPassword = randomBytes(12).toString('hex');
let service: TestService;
let admin: string, employee: string, betaAdmin: string;
let url: URL;

before(async () => {
  service = await TestService.start();
  admin = await service.login('admin');
  employee = await service.login('employee');
  await service.enableTestModel(admin);
  const created = await service.request('POST', '/workspaces', admin, {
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
  const { port } = service.app.server.address() as { port: number };
  url = new URL(`http://127.0.0.1:${port}/mcp`);
});
after(() => service.close());

const confirm = (password = service.password) => ({ reason: 'Synthetic MCP check', password });
const setMcp = (token: string, enabled: boolean, password?: string) =>
  service.request('POST', '/admin/mcp', token, { enabled, ...confirm(password) });
const makeKey = async (name: string, scopes: string[], token = admin, password = service.password) => {
  const key = await service.request('POST', '/api-keys', token, { name, scopes, ...confirm(password) });
  assert.equal(key.status, 200, JSON.stringify(key.body));
  return key.body.token as string;
};
const allScopes = ['mcp:tools', 'runs:read', 'runs:write', 'sources:write'];
const connect = async (token: string) => {
  const client = new Client({ name: 'synthetic-client', version: '1.0.0' });
  await client.connect(
    new StreamableHTTPClientTransport(url, { requestInit: { headers: { Authorization: 'Bearer ' + token } } }),
  );
  return client;
};
const raw = (headers: Record<string, string>) =>
  fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  });
const callTool = async (client: Client, name: string, args: Record<string, unknown>) => {
  const result: any = await client.callTool({ name, arguments: args });
  const text = result.content[0].text as string;
  return { error: Boolean(result.isError), text, data: result.isError ? undefined : JSON.parse(text) };
};
const approvedAgent = async (extra: Record<string, unknown> = {}) => {
  const proposed = await service.request('POST', '/agents', admin, {
    name: 'MCP agent',
    description: 'Synthetic agent for MCP tests',
    instructions: 'Answer only with short synthetic summaries.',
    model: 'test',
    mode: 'chat',
    tools: [],
    memory: 'none',
    reason: 'Propose synthetic agent',
    password: service.password,
    ...extra,
  });
  assert.equal(proposed.status, 200, JSON.stringify(proposed.body));
  const decided = await service.request(
    'POST',
    `/agents/${proposed.body.id}/decision`,
    await service.login('reviewer'),
    {
      decision: 'approve',
      expectedVersion: 1,
      reason: 'Reviewed instructions and tools',
      password: service.password,
    },
  );
  assert.equal(decided.status, 200, JSON.stringify(decided.body));
  return proposed.body.id as string;
};

// @req FR-31 INV-01 INV-10 INV-12
test('MCP is off by default, and only an administrator with a fresh password and a reason turns it on', async () => {
  const key = await makeKey('Early key', allScopes);
  const early = await raw({ authorization: 'Bearer ' + key });
  assert.equal(early.status, 403);
  assert.match((await early.json()).error, /not enabled/);
  assert.equal((await service.request('GET', '/admin/mcp', admin)).body.enabled, false);
  assert.equal((await setMcp(employee, true)).status, 403);
  assert.equal((await setMcp(admin, true, 'wrong-password-value')).status, 401);
  assert.equal(
    (await service.request('POST', '/admin/mcp', admin, { enabled: true, password: service.password })).status,
    400,
  );
  assert.equal((await setMcp(admin, true)).status, 200);
  const trail = (await service.request('GET', '/trail', admin)).body as any[];
  assert.ok(trail.some(e => e.type === 'mcp.enabled'));
  assert.equal((await raw({ authorization: 'Bearer ' + key })).status, 200);
  assert.equal((await service.request('GET', '/admin/mcp', admin)).body.enabled, true);
});

// @req FR-31 INV-01 INV-10 INV-12
test('a client lists exactly the fixed tools, none of which approve, write or decide', async () => {
  const client = await connect(await makeKey('Full key', allScopes));
  const names = (await client.listTools()).tools.map(t => t.name).sort();
  assert.deepEqual(names, ['list_runs', 'read_run', 'source_search', 'start_run']);
  assert.ok(names.every(n => !/approve|decide|gate|write|file|policy|execute|command/.test(n)));
  const reader = await connect(await makeKey('Read key', ['mcp:tools', 'runs:read']));
  assert.deepEqual((await reader.listTools()).tools.map(t => t.name).sort(), [
    'list_runs',
    'read_run',
    'source_search',
  ]);
  const refused = await callTool(reader, 'start_run', { input: 'Synthetic', preset: 'general' }).catch(e => e);
  assert.ok(refused instanceof Error || refused.error, 'a tool the scope does not list cannot be called');
  await client.close();
  await reader.close();
});

// @req FR-31 INV-01 INV-10 INV-12
test('credentials without mcp:tools, cookies, browser origins and human sessions are denied', async () => {
  const noScope = await makeKey('No MCP scope', ['runs:read', 'runs:write']);
  assert.equal((await raw({ authorization: 'Bearer ' + noScope })).status, 403);
  assert.equal((await raw({})).status, 401);
  assert.equal((await raw({ cookie: 'pin_session=' + employee })).status, 401);
  assert.equal(
    (await raw({ authorization: 'Bearer ' + employee })).status,
    403,
    'a human session is not an MCP credential',
  );
  const key = await makeKey('Origin key', allScopes);
  assert.equal((await raw({ authorization: 'Bearer ' + key, origin: 'https://evil.example' })).status, 403);
  assert.equal((await fetch(url, { headers: { authorization: 'Bearer ' + key } })).status, 405);
  await assert.rejects(connect(noScope));
});

// @req FR-31 INV-01 INV-10 INV-12
test('start_run goes through normal admission and read_run returns the run to its owner only', async () => {
  const agentId = await approvedAgent();
  const keyToken = await makeKey('Runner', allScopes);
  const client = await connect(keyToken);
  const started = await callTool(client, 'start_run', { input: 'Synthetic summary request', agentId });
  assert.equal(started.error, false, started.text);
  await untilTerminal(service, keyToken, started.data.runId);
  const read = await callTool(client, 'read_run', { runId: started.data.runId });
  assert.equal(read.data.status, 'completed');
  assert.match(read.data.notice, /untrusted/);
  const listed = await callTool(client, 'list_runs', {});
  assert.deepEqual(
    listed.data.runs.map((r: any) => r.id),
    [started.data.runId],
  );
  const preset = await callTool(client, 'start_run', { input: 'Synthetic general chat', preset: 'general' });
  assert.equal(preset.error, false, preset.text);
  assert.equal((await callTool(client, 'start_run', { input: 'x', agentId, preset: 'general' })).error, true);
  assert.equal((await callTool(client, 'start_run', { input: 'x', agentId: 'unknown-agent' })).error, true);
  // The employee's own runs are invisible to the app's key.
  const other = (
    await service.request('POST', '/runs', employee, {
      mode: 'chat',
      model: 'test',
      preset: 'general',
      input: 'Employee chat',
    })
  ).body;
  const denied = await callTool(client, 'read_run', { runId: other.id });
  assert.equal(denied.error, true);
  assert.match(denied.text, /denied/);
  assert.ok(!(await callTool(client, 'list_runs', {})).text.includes(other.id));
  const trail = await service.c.store.events('demo');
  const calls = trail.filter(e => e.type === 'mcp.tool.called');
  assert.ok(calls.length >= 6);
  assert.ok(calls.every(e => typeof e.data.clientId === 'string' && e.data.credentialKind === 'api'));
  assert.ok(calls.some(e => JSON.stringify(e).includes('refused')));
  await client.close();
});

// @req FR-31 INV-01 INV-10 INV-12
test('source_search returns cited chunks from runs the caller may open, and nothing from other callers', async () => {
  const agentId = await approvedAgent({ name: 'Document agent', mode: 'documents', tools: ['documents.read'] });
  const keyToken = await makeKey('Searcher', allScopes);
  const client = await connect(keyToken);
  const started = await callTool(client, 'start_run', { input: 'Check the synthetic procedure', agentId });
  assert.equal(started.error, false, started.text);
  const retained = await service.request('POST', `/runs/${started.data.runId}/sources`, keyToken, {
    name: 'sop.md',
    text: 'Line clearance procedure: remove labels and packaging before the next batch.',
  });
  assert.equal(retained.status, 200, JSON.stringify(retained.body));
  const found = await callTool(client, 'source_search', { query: 'line clearance procedure' });
  assert.equal(found.data.results.length, 1);
  assert.match(found.data.results[0].citation, /^pin-source:/);
  assert.equal(found.data.results[0].name, 'sop.md');
  // Another key of the same workspace owns no such run, so it sees nothing.
  const stranger = await connect(await makeKey('Stranger', allScopes));
  assert.deepEqual((await callTool(stranger, 'source_search', { query: 'line clearance procedure' })).data.results, []);
  // The query text itself never reaches the Trail.
  const trail = JSON.stringify(await service.c.store.events('demo'));
  assert.ok(!trail.includes('line clearance procedure'));
  await client.close();
  await stranger.close();
});

// @req FR-31 INV-01 INV-10 INV-12
test('a delegation acts for its user, bounded by the delegated scopes', async () => {
  const clientKey = await makeKey('Delegate app', ['mcp:tools', 'runs:read']);
  const clientId = (await service.request('GET', '/me', clientKey)).body.actor.id;
  const delegated = await service.request('POST', '/delegations', employee, {
    clientId,
    scopes: ['mcp:tools', 'runs:read'],
    purpose: 'Synthetic delegation for MCP',
  });
  assert.equal(delegated.status, 200, JSON.stringify(delegated.body));
  const chat = (
    await service.request('POST', '/runs', employee, {
      mode: 'chat',
      model: 'test',
      preset: 'general',
      input: 'Delegated chat',
    })
  ).body;
  const client = await connect(delegated.body.token);
  assert.deepEqual((await client.listTools()).tools.map(t => t.name).sort(), [
    'list_runs',
    'read_run',
    'source_search',
  ]);
  assert.equal((await callTool(client, 'read_run', { runId: chat.id })).data.id, chat.id);
  await service.request('DELETE', `/delegations/${delegated.body.id}`, employee);
  await assert.rejects(connect(delegated.body.token));
  await client.close().catch(() => undefined);
});

// @req FR-31 INV-01 INV-10 INV-12
test('another workspace has its own switch and cannot read this workspace runs', async () => {
  const betaKey = await makeKey('Beta key', allScopes, betaAdmin, betaPassword);
  assert.equal((await raw({ authorization: 'Bearer ' + betaKey })).status, 403, 'beta has not enabled MCP');
  assert.equal((await setMcp(betaAdmin, true, betaPassword)).status, 200);
  const client = await connect(betaKey);
  const demoRun = (
    await service.request('POST', '/runs', employee, {
      mode: 'chat',
      model: 'test',
      preset: 'general',
      input: 'Demo chat',
    })
  ).body;
  const denied = await callTool(client, 'read_run', { runId: demoRun.id });
  assert.equal(denied.error, true);
  assert.match(denied.text, /not found/i);
  await client.close();
  assert.equal((await setMcp(betaAdmin, false, betaPassword)).status, 200);
  assert.equal((await raw({ authorization: 'Bearer ' + betaKey })).status, 403);
});

// @req FR-31 INV-01 INV-10 INV-12
test('start_run respects the privacy block before any run is stored', async () => {
  const agentId = await approvedAgent({ name: 'Privacy agent' });
  const secret = 'Projekt Nachtigall';
  const rules = {
    policy: {
      matrix: { ordinary: { hosted: 'warn', private: 'warn' }, controlled: { hosted: 'mask', private: 'warn' } },
      strictPrivate: true,
    },
    kindActions: {},
    terms: [{ term: secret, category: 'project', action: 'block' }],
    patterns: [],
  };
  const saved = await service.request('PUT', '/privacy/screening', admin, { rules, ...confirm() });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  const client = await connect(await makeKey('Privacy runner', allScopes));
  const blocked = await callTool(client, 'start_run', { input: `Summarise ${secret}`, agentId });
  assert.equal(blocked.error, true);
  assert.match(blocked.text, /privacy policy/);
  assert.deepEqual((await callTool(client, 'list_runs', {})).data.runs, []);
  await client.close();
});

// @req FR-31 INV-01 INV-10 INV-12
test('start_run respects the budget: an exhausted workspace cap refuses a hosted agent', async () => {
  const agentId = await approvedAgent({ name: 'Hosted agent', model: 'deepseek' });
  const set = (capUsd: number | null) =>
    service.request('PUT', '/admin/budgets/workspace/demo', admin, { capUsd, ...confirm() });
  assert.equal((await set(1)).status, 200);
  await service.c.budget.admit({
    actor: { id: 'employee', workspace: 'demo', tenant: 'demo-org' },
    runId: 'mcp-budget-run',
    attemptId: 'mcp-budget-attempt',
    estimateUsd: 0.6,
    credentialRef: 'acme',
  });
  assert.equal((await set(0.5)).status, 200);
  const client = await connect(await makeKey('Budget runner', allScopes));
  const refused = await callTool(client, 'start_run', { input: 'Synthetic hosted request', agentId });
  assert.equal(refused.error, true);
  assert.match(refused.text, /budget/i);
  await client.close();
  await set(null);
});
