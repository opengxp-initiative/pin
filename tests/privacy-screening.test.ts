import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { TestService } from './harness.ts';
import { demoScope } from '../apps/server/src/store.ts';
import { untilTerminal } from './workspace-support.ts';
import { prepareChatInput } from '../apps/web/src/privacy/chatInput.ts';

// Hosted-route cases never reach the model: they are blocked, or created as controlled documents runs
// (no inference at creation). Mask and warn dispatch is exercised through the synthetic test route.
const betaPassword = randomBytes(12).toString('hex');
let service: TestService;
let tokens: Record<string, string>;
let betaAdmin: string;

const CODENAME = 'Projekt Nachtigall';
const COMPOUND = 'ZX-4410-Q';
const EMAIL = 'anna.weber@example.org';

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

const call = (method: string, path: string, who: string, body?: unknown) =>
  service.request(method, path, tokens[who] ?? who, body);

const rules = (extra: Record<string, unknown> = {}) => ({
  policy: {
    matrix: {
      ordinary: { hosted: 'warn', private: 'warn' },
      controlled: { hosted: 'mask', private: 'warn' },
    },
    strictPrivate: false,
  },
  kindActions: {},
  terms: [
    { term: CODENAME, category: 'project', action: 'block' },
    { term: COMPOUND, category: 'compound', action: 'mask' },
  ],
  patterns: [],
  ...extra,
});
const save = (body: unknown, who = 'admin', password = service.password) =>
  call('PUT', '/privacy/screening', who, { reason: 'Test glossary', password, ...(body as object) });
const policyWith = (matrix: Record<string, unknown>, strictPrivate = false) =>
  rules({ policy: { matrix, strictPrivate } });
const defaults = {
  ordinary: { hosted: 'warn', private: 'warn' },
  controlled: { hosted: 'mask', private: 'warn' },
};
const events = async (who = 'admin') => (await call('GET', '/trail', who)).body as any[];

// @req FR-11 M5-1
test('only admin or privacy sessions with reauthentication can change rules', async () => {
  assert.equal((await call('GET', '/privacy/screening', 'employee')).status, 403);
  assert.equal((await save({ rules: rules() }, 'employee')).status, 403);
  assert.equal((await save({ rules: rules() }, 'admin', 'wrong-password-value')).status, 401);
  const noReason = await call('PUT', '/privacy/screening', 'admin', { rules: rules(), password: service.password });
  assert.equal(noReason.status, 400);
  const bad = await save({
    rules: rules({ patterns: [{ id: 'bad-one', label: 'x', kind: 'batch', pattern: '(a+)+$' }] }),
  });
  assert.equal(bad.status, 400);
  const saved = await save({ rules: rules() });
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.equal(saved.body.version, 1);
  assert.equal(saved.body.salt, undefined);
  assert.equal((await save({ rules: rules(), expectedVersion: 0 })).status, 409);
  const read = (await call('GET', '/privacy/screening', 'admin')).body;
  assert.equal(read.rules.terms.length, 2);
});

// @req FR-11 INV-01
test('a privacy duty holder who is otherwise an employee manages screening', async () => {
  const user = service.c.auth.newHuman(
    { id: 'pia', name: 'pia', role: 'employee', password: service.password },
    demoScope,
  );
  await service.c.store.put('user', user, demoScope);
  const assigned = await call('PUT', '/users/pia/roles', 'admin', {
    roles: ['privacy'],
    reason: 'Assign duty role',
    password: service.password,
  });
  assert.equal(assigned.status, 200, JSON.stringify(assigned.body));
  tokens.pia = await service.login('pia');
  assert.equal((await call('GET', '/privacy/screening', 'pia')).status, 200);
  const saved = await save({ rules: rules() }, 'pia');
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
});

// @req FR-11
test('members get hashed rules: no block or mask term appears in plaintext', async () => {
  const response = await call('GET', '/privacy/screening/client-rules', 'employee');
  assert.equal(response.status, 200);
  const text = JSON.stringify(response.body).toLowerCase();
  for (const secret of ['nachtigall', 'zx-4410', 'zx 4410', 'projekt']) assert.ok(!text.includes(secret), secret);
  assert.equal(response.body.rules.terms.length, 0);
  assert.equal(response.body.rules.hashedTerms.entries.length, 2);
  assert.equal((await call('GET', '/privacy/screening/client-rules', 'nobody')).status, 401);
});

// @req INV-14 M1-7 FR-11
test('hosted block: run creation, gateway, agent run and infer are all refused before dispatch', async () => {
  const input = `Bitte fasse ${CODENAME} zusammen`;
  const chat = await call('POST', '/runs', 'employee', { mode: 'chat', model: 'deepseek', preset: 'general', input });
  assert.equal(chat.status, 422, JSON.stringify(chat.body));
  assert.match(chat.body.error, /confidential term/);
  assert.ok(!JSON.stringify(chat.body).includes('Nachtigall'), 'message must not echo the term');
  const documents = await call('POST', '/runs', 'employee', {
    mode: 'documents',
    model: 'deepseek',
    preset: 'completeness',
    input,
  });
  assert.equal(documents.status, 422);

  const viaGateway = await service.app.inject({
    method: 'POST',
    url: '/v1/chat/completions',
    headers: { authorization: 'Bearer ' + tokens.employee },
    payload: { model: 'deepseek-flash', messages: [{ role: 'user', content: input }] },
  });
  assert.equal(viaGateway.statusCode, 422, viaGateway.body);

  const agent = (
    await call('POST', '/agents', 'admin', {
      name: 'Hosted summariser',
      description: 'Summarises synthetic text',
      instructions: 'Answer only with short synthetic summaries.',
      model: 'deepseek',
      mode: 'chat',
      tools: [],
      memory: 'none',
      reason: 'Propose hosted agent',
      password: service.password,
    })
  ).body;
  await call('POST', `/agents/${agent.id}/decision`, 'reviewer', {
    decision: 'approve',
    expectedVersion: 1,
    reason: 'Reviewed',
    password: service.password,
  });
  const agentRun = await call('POST', `/agents/${agent.id}/runs`, 'employee', { input });
  assert.equal(agentRun.status, 422, JSON.stringify(agentRun.body));

  // Infer: a clean controlled run on the hosted route, then a blocked follow-up text.
  const clean = (
    await call('POST', '/runs', 'employee', {
      mode: 'documents',
      model: 'deepseek',
      preset: 'completeness',
      input: 'Harmlose Frage',
    })
  ).body;
  assert.equal(clean.status, 'completed');
  const infer = await call('POST', `/runs/${clean.id}/infer`, 'employee', { input });
  assert.equal(infer.status, 422, JSON.stringify(infer.body));
  const after = (await call('GET', `/runs/${clean.id}`, 'employee')).body.run;
  assert.equal(after.inferenceAdmittedAt, undefined, 'a blocked text never reaches admission');
});

// @req INV-14 FR-11
test('hosted controlled run masks; ordinary hosted would warn; the run records a marker, not text', async () => {
  const input = `Frage zu ${COMPOUND} von ${EMAIL}`;
  const created = await call('POST', '/runs', 'employee', {
    mode: 'documents',
    model: 'deepseek',
    preset: 'completeness',
    input,
  });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const run = created.body;
  assert.equal(run.input, 'Frage zu [TERM_1] von [EMAIL_1]');
  assert.equal(run.privacy.masked, true);
  assert.equal(run.privacy.decision, 'mask');
  assert.deepEqual(run.privacy.counts, { email: 1, term: 1 });
  const detail = (await call('GET', `/runs/${run.id}`, 'employee')).body;
  const screened = detail.events.find((e: any) => e.type === 'privacy.screened');
  assert.equal(screened.data.masked, true);
  assert.ok(!JSON.stringify(detail.events).includes(EMAIL), 'events never carry the matched email');
  assert.ok(!JSON.stringify(detail.events).includes(COMPOUND));
});

// @req INV-14 FR-11
test('private route: allow with a warning by default, block capped to warn, strict private blocks', async () => {
  const input = `Zusammenfassung ${CODENAME} an ${EMAIL}`;
  const warned = await call('POST', '/runs', 'employee', { mode: 'chat', model: 'test', preset: 'general', input });
  assert.equal(warned.status, 200, JSON.stringify(warned.body));
  assert.equal(warned.body.privacy.decision, 'warn');
  assert.equal(warned.body.input, input, 'warn leaves the text untouched');
  await untilTerminal(service, tokens.employee, warned.body.id);

  assert.equal((await save({ rules: policyWith(defaults, true) })).status, 200);
  const blocked = await call('POST', '/runs', 'employee', { mode: 'chat', model: 'test', preset: 'general', input });
  assert.equal(blocked.status, 422);
  assert.match(blocked.body.error, /privacy policy/);

  const maskPrivate = {
    ordinary: { hosted: 'warn', private: 'mask' },
    controlled: { hosted: 'mask', private: 'mask' },
  };
  assert.equal((await save({ rules: policyWith(maskPrivate) })).status, 200);
  const masked = await call('POST', '/runs', 'employee', {
    mode: 'chat',
    model: 'test',
    preset: 'general',
    input: `Mail ${EMAIL} und ${COMPOUND}`,
  });
  assert.equal(masked.body.input, 'Mail [EMAIL_1] und [TERM_1]');
  assert.equal(masked.body.privacy.masked, true);
  await untilTerminal(service, tokens.employee, masked.body.id);

  // Infer through the private route dispatches the masked text, sources included.
  const run = (
    await call('POST', '/runs', 'employee', {
      mode: 'documents',
      model: 'test',
      preset: 'completeness',
      input: 'Frage',
    })
  ).body;
  await call('POST', `/runs/${run.id}/sources`, 'employee', { name: 'n.txt', text: `Kontakt ${EMAIL}` });
  const infer = await call('POST', `/runs/${run.id}/infer`, 'employee', { input: `Wer ist ${EMAIL}?` });
  assert.equal(infer.status, 200, JSON.stringify(infer.body));
  assert.equal(infer.body.inferenceInput, 'Wer ist [EMAIL_1]?');
  assert.ok(!infer.body.modelInput.includes(EMAIL));
  assert.match(infer.body.modelInput, /Kontakt \[EMAIL_1\]/);
  await untilTerminal(service, tokens.employee, run.id);
});

// @req INV-14
test('the Trail never contains matched text, only kinds and counts', async () => {
  const all = JSON.stringify(
    [...(await events()), ...(await events('employee'))].filter((e: any) => e.type.startsWith('privacy.')),
  );
  assert.match(all, /privacy\.screened/);
  assert.match(all, /privacy\.rules-changed/);
  for (const secret of [CODENAME, 'Nachtigall', COMPOUND, EMAIL, 'anna.weber'])
    assert.ok(!all.includes(secret), secret);
});

// @req FR-11 INV-01
test('workspaces are isolated: beta has no glossary and is not blocked by alpha rules', async () => {
  const betaRules = (await call('GET', '/privacy/screening/client-rules', betaAdmin)).body;
  assert.equal(betaRules.version, 0);
  assert.equal(betaRules.rules.hashedTerms.entries.length, 0);
  assert.equal((await call('GET', '/privacy/screening', 'employee')).status, 403);
  const betaSaved = await service.request('PUT', '/privacy/screening', betaAdmin, {
    rules: rules({ terms: [{ term: 'Beta Geheimnis', category: 'x', action: 'warn' }] }),
    reason: 'Beta glossary',
    password: betaPassword,
  });
  assert.equal(betaSaved.status, 200, JSON.stringify(betaSaved.body));
  assert.equal(betaSaved.body.version, 1);
  const alpha = (await call('GET', '/privacy/screening', 'admin')).body;
  assert.ok(alpha.version >= 1 && alpha.rules.terms.every((t: any) => t.term !== 'Beta Geheimnis'));
  const alphaClient = JSON.stringify((await call('GET', '/privacy/screening/client-rules', 'employee')).body);
  const betaClient = JSON.stringify((await call('GET', '/privacy/screening/client-rules', betaAdmin)).body);
  assert.notEqual(alphaClient, betaClient);
});

// @req FR-38 INV-14
test('private chat stores the locally prepared message and direct chat requests cannot bypass credential masking', async () => {
  assert.equal((await save({ rules: rules() })).status, 200);
  const bundle = (await call('GET', '/privacy/screening/client-rules', 'employee')).body.rules;
  const draft = prepareChatInput('Contact: Mira Winter, mira@example.org for ' + CODENAME, bundle, 'private');
  assert.equal(draft.outgoing, 'Contact: [PERSON_1], [EMAIL_1] for [TERM_1]');
  for (const [input, isPrivate] of [
    [draft.outgoing, true],
    ['password=synthetic-credential', true],
    ['password=synthetic-credential', false],
  ] as const) {
    const created = await call('POST', '/runs', 'employee', {
      mode: 'chat',
      private: isPrivate,
      model: 'test',
      preset: 'general',
      input,
    });
    assert.equal(created.status, 200, JSON.stringify(created.body));
    const run = created.body;
    assert.equal(run.input, input === draft.outgoing ? input : 'password=[SECRET]');
    if (input !== draft.outgoing) assert.deepEqual(run.privacy.counts, isPrivate ? {} : { secret: 1 });
    await untilTerminal(service, tokens.employee, run.id);
    const detail = await call('GET', '/runs/' + run.id, 'employee');
    assert.equal(detail.status, 200);
    assert.ok(detail.body.run.output.includes(run.input));
    const trail = (await events('employee')).filter(event => event.runId === run.id);
    assert.doesNotMatch(JSON.stringify([run, detail.body, trail]), /Mira Winter|mira@|Nachtigall|synthetic-credential/);
  }
});
