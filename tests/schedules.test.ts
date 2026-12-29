process.env.PIN_SCHEDULER = 'off';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { TestService } from './harness.ts';
import { demoScope } from '../apps/server/src/store.ts';
import { ScheduleWorker } from '../apps/server/src/schedule-worker.ts';
import { nextFire } from '@pin/core/schedule-time';
import { untilTerminal } from './workspace-support.ts';

const MIN = 60_000;
const betaPassword = randomBytes(12).toString('hex');
let service: TestService;
let tokens: Record<string, string>;
let betaAdmin: string;
let clock = Date.now();
let worker: ScheduleWorker;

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
  worker = new ScheduleWorker(service.c, service.runs, () => clock);
});
after(() => service.close());

const auth = (extra: Record<string, unknown> = {}) => ({
  reason: 'Synthetic schedule check',
  password: service.password,
  ...extra,
});
const mkAgent = async (extra: Record<string, unknown> = {}) => {
  const body = auth({
    name: 'Synthetic summariser',
    description: 'Summarises synthetic text',
    instructions: 'Answer only with short synthetic summaries.',
    model: 'test',
    mode: 'chat',
    tools: [],
    memory: 'none',
    ...extra,
  });
  const agent = (await service.request('POST', '/agents', tokens.admin, body)).body;
  await service.request(
    'POST',
    `/agents/${agent.id}/decision`,
    tokens.reviewer,
    auth({ decision: 'approve', expectedVersion: 1 }),
  );
  return agent;
};
const hourly = { kind: 'interval', intervalMinutes: 60 };
const draft = (agent: any, extra: Record<string, unknown> = {}) =>
  auth({
    agentId: agent.id,
    agentVersion: 1,
    input: 'Summarise the synthetic ledger',
    timing: hourly,
    timezone: 'Europe/Berlin',
    ...extra,
  });
const propose = (agent: any, extra: Record<string, unknown> = {}, who = 'employee') =>
  service.request('POST', '/schedules', tokens[who], draft(agent, extra));
const decide = (id: string, decision: string, who = 'reviewer', version = 1) =>
  service.request('POST', `/schedules/${id}/decision`, tokens[who], auth({ decision, expectedVersion: version }));
const live = async (extra: Record<string, unknown> = {}, who = 'reviewer') => {
  const agent = await mkAgent();
  const schedule = (await propose(agent, extra)).body;
  assert.equal((await decide(schedule.id, 'approve', who)).status, 200);
  return { agent, id: schedule.id as string };
};
const head = (id: string) => service.c.store.get('schedule', id, demoScope) as Promise<any>;
const firings = (id: string) =>
  service.request('GET', `/schedules/${id}/firings`, tokens.admin).then(r => r.body as any[]);
const trail = async (type: string, id: string) =>
  (await service.c.store.events('demo')).filter(e => e.type === type && e.data.scheduleId === id);
const setPolicy = async (change: (p: any) => void) => {
  const policy = (await service.request('GET', '/policy', tokens.admin)).body;
  change(policy);
  assert.equal(
    (
      await service.request('PUT', '/policy', tokens.admin, {
        ...policy,
        reason: 'Synthetic policy change',
        password: service.password,
      })
    ).status,
    200,
  );
};
const setSettings = (extra: Record<string, unknown>) =>
  service.request(
    'PUT',
    '/schedule-settings',
    tokens.admin,
    auth({
      delegationMaxDays: 90,
      minIntervalMinutes: 60,
      requireIndependentApprovers: false,
      maxConsecutiveFailures: 3,
      ...extra,
    }),
  );
const due = async (id: string, offsetMs = 5000) => {
  clock = (await head(id)).nextFireAt + offsetMs;
};

// @req FR-13 M2-4
test('propose, self-approval is refused, a different person approves', async () => {
  const agent = await mkAgent();
  const proposed = await propose(agent);
  assert.equal(proposed.status, 200, JSON.stringify(proposed.body));
  assert.equal(proposed.body.status, 'proposed');
  assert.equal((await decide(proposed.body.id, 'approve', 'employee')).status, 403);
  assert.equal(
    (await service.request('POST', '/schedules', tokens.employee, { ...draft(agent), password: 'wrong' })).status,
    401,
  );
  const approved = await decide(proposed.body.id, 'approve');
  assert.equal(approved.status, 200, JSON.stringify(approved.body));
  assert.equal(approved.body.status, 'active');
  assert.ok(approved.body.nextFireAt > Date.now());
  assert.equal((await service.request('GET', '/schedules', tokens.employee)).body.length > 0, true);
  const stale = await propose(agent, { agentVersion: 2 });
  assert.equal(stale.status, 409, 'must pin the approved agent version');
  for (const type of ['schedule.proposed', 'schedule.approved'])
    assert.equal((await trail(type, proposed.body.id)).length, 1, type);
  const event = (await trail('schedule.approved', proposed.body.id))[0].data;
  assert.match(event.title, /Synthetic summariser/);
  assert.ok(event.link.includes(proposed.body.id));
  assert.equal(JSON.stringify(event).includes('ledger'), false, 'no input text in event payloads');
  await decide(proposed.body.id, 'retire');
  assert.equal((await trail('schedule.retired', proposed.body.id)).length, 1);
});

// @req FR-13 M2-4
test('requireIndependentApprovers needs an approver other than the agent approver', async () => {
  await setSettings({ requireIndependentApprovers: true });
  const agent = await mkAgent();
  const schedule = (await propose(agent)).body;
  assert.equal((await decide(schedule.id, 'approve', 'reviewer')).status, 403);
  assert.equal((await decide(schedule.id, 'approve', 'admin')).status, 200);
  await decide(schedule.id, 'retire');
  await setSettings({});
});

// @req FR-13
test('delegation lifetime is capped by the workspace maximum; the minimum interval can be lowered', async () => {
  await setSettings({ delegationMaxDays: 30 });
  const agent = await mkAgent();
  assert.equal((await propose(agent, { delegationDays: 60 })).status, 400);
  const short = await propose(agent, { delegationDays: 10 });
  assert.equal(short.status, 200, JSON.stringify(short.body));
  assert.equal((await propose(agent)).body.delegationDays, 30, 'defaults to the maximum');
  await setSettings({});
  assert.equal((await propose(agent, { timing: { kind: 'interval', intervalMinutes: 30 } })).status, 400);
  assert.equal((await propose(agent, { timing: { kind: 'cron', expression: '*/15 * * * *' } })).status, 400);
  assert.equal((await propose(agent, { timing: { kind: 'cron', expression: 'not a cron' } })).status, 400);
  await setSettings({ minIntervalMinutes: 15 });
  assert.equal((await propose(agent, { timing: { kind: 'interval', intervalMinutes: 15 } })).status, 200);
  assert.equal((await propose(agent, { timing: hourly, catchUp: 'once', startingDeadlineMinutes: 45 })).status, 400);
  await setSettings({});
});

// @req FR-13
test('next fire follows Berlin wall-clock time across both DST changes', () => {
  const table = { kind: 'cron' as const, expression: '30 2 * * *', timezone: 'Europe/Berlin' };
  const days = (from: string, count: number) => {
    const out: string[] = [];
    for (let at = Date.parse(from), i = 0; i < count; i++) out.push(new Date((at = nextFire(table, at))).toISOString());
    return out;
  };
  // Spring forward 29 March 2026: 02:30 does not exist, so the run starts at 03:00 (01:00 UTC).
  assert.deepEqual(days('2026-03-27T12:00:00Z', 3), [
    '2026-03-28T01:30:00.000Z',
    '2026-03-29T01:00:00.000Z',
    '2026-03-30T00:30:00.000Z',
  ]);
  // Fall back 25 October 2026: 02:30 happens twice, and fires once at the first.
  assert.deepEqual(days('2026-10-23T12:00:00Z', 3), [
    '2026-10-24T00:30:00.000Z',
    '2026-10-25T00:30:00.000Z',
    '2026-10-26T01:30:00.000Z',
  ]);
  const weekdays = { kind: 'cron' as const, expression: '0 9 * * 1-5', timezone: 'Europe/Berlin' };
  assert.equal(
    new Date(nextFire(weekdays, Date.parse('2026-10-02T08:00:00Z'))).toISOString(),
    '2026-10-05T07:00:00.000Z',
  );
});

// @req FR-13
test('a timetable that never fires or fires every minute is refused as a client error, without a long computation', async () => {
  const agent = await mkAgent();
  const cron = (expression: string) => propose(agent, { timing: { kind: 'cron', expression } });
  const never = await cron('0 0 31 2 *');
  assert.equal(never.status, 400, JSON.stringify(never.body));
  assert.match(never.body.error, /does not fire/);
  const started = Date.now();
  const everyMinute = await cron('* * * * *');
  assert.equal(everyMinute.status, 400, JSON.stringify(everyMinute.body));
  assert.match(everyMinute.body.error, /at most one firing every 60 minutes/);
  assert.ok(Date.now() - started < 1500, `refusal took ${Date.now() - started} ms`);
});

// @req FR-13 M4-5
test('one firing under concurrent workers and after a restart', async () => {
  const { id } = await live();
  await due(id);
  const others = [
    new ScheduleWorker(service.c, service.runs, () => clock),
    new ScheduleWorker(service.c, service.runs, () => clock),
  ];
  await Promise.all([worker.tick(), ...others.map(other => other.tick())]);
  await new ScheduleWorker(service.c, service.runs, () => clock).tick();
  const rows = await firings(id);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].outcome, 'run');
  const runs = (await service.c.store.list('run', demoScope)).filter(run => run.schedule?.id === id);
  assert.equal(runs.length, 1);
  assert.equal(runs[0].actorId, 'employee');
  assert.equal(runs[0].preset, 'agent');
  assert.equal((await trail('schedule.fired', id)).length, 1);
  await untilTerminal(service, tokens.employee, runs[0].id);
  await decide(id, 'retire');
});

// @req FR-13 INV-03
test('skip records the miss; once fires only inside the starting deadline; never a backfill', async () => {
  const skipping = await live();
  const once = await live({ catchUp: 'once' });
  clock = (await head(once.id)).nextFireAt + 20 * MIN;
  await worker.tick();
  assert.equal((await firings(skipping.id))[0].outcome, 'missed');
  assert.equal((await trail('schedule.missed', skipping.id)).length, 1);
  assert.equal(
    (await service.c.store.list('run', demoScope)).some(run => run.schedule?.id === skipping.id),
    false,
  );
  const caught = await firings(once.id);
  assert.equal(caught.length, 1);
  assert.equal(caught[0].outcome, 'run');
  assert.equal(caught[0].catchUp, true);
  assert.ok((await head(once.id)).nextFireAt > clock, 'the next slot is in the future; nothing is replayed');
  for (const schedule of [skipping, once]) await decide(schedule.id, 'retire');
  // Past the starting deadline (30 minutes for an hourly schedule) even `once` records a miss.
  const late = await live({ catchUp: 'once' });
  clock = (await head(late.id)).nextFireAt + 45 * MIN;
  await worker.tick();
  const rows = await firings(late.id);
  assert.deepEqual(
    rows.map(row => row.outcome),
    ['missed'],
  );
  assert.equal(
    (await service.c.store.list('run', demoScope)).some(run => run.schedule?.id === late.id),
    false,
  );
  await decide(late.id, 'retire');
});

// @req FR-13 M5-2
test('pauses on a revoked tool and resumes only after a new approved version', async () => {
  const agent = await mkAgent({ name: 'Document checker', mode: 'documents', tools: ['documents.read'] });
  const schedule = (await propose(agent)).body;
  assert.equal(schedule.status, 'proposed', JSON.stringify(schedule));
  await decide(schedule.id, 'approve');
  await setPolicy(policy => (policy.tools = policy.tools.filter((tool: string) => tool !== 'documents.read')));
  await due(schedule.id);
  await worker.tick();
  const paused = await head(schedule.id);
  assert.equal(paused.status, 'paused');
  assert.equal(paused.pauseReason, 'tool-revoked');
  assert.equal((await firings(schedule.id)).length, 0);
  const shown = (await service.request('GET', '/schedules', tokens.employee)).body.find(
    (s: any) => s.id === schedule.id,
  );
  assert.match(shown.pauseHint, /A tool this agent needs was revoked/);
  assert.equal((await decide(schedule.id, 'resume', 'employee')).status, 409);
  assert.equal((await trail('schedule.paused', schedule.id))[0].data.reason, 'tool-revoked');
  await setPolicy(policy => policy.tools.push('documents.read'));
  assert.equal((await decide(schedule.id, 'resume', 'employee')).status, 200);
  await decide(schedule.id, 'retire');
});

// @req FR-13 INV-04
test('a controlled schedule produces a run for review, never a command', async () => {
  const agent = await mkAgent({ name: 'Controlled checker', mode: 'documents', tools: ['documents.read'] });
  const schedule = (await propose(agent)).body;
  await decide(schedule.id, 'approve');
  await due(schedule.id);
  await worker.tick();
  const run = (await service.c.store.list('run', demoScope)).find(r => r.schedule?.id === schedule.id);
  assert.ok(run, JSON.stringify(await firings(schedule.id)));
  assert.equal(run.profile, 'controlled');
  assert.ok(run.reviewers.length > 0 && !run.reviewers.includes(run.actorId));
  assert.deepEqual(run.agent.tools, ['documents.read']);
  assert.equal((await service.c.store.list('command', demoScope)).length, 0);
  // No proposal of this run exists, let alone a decided or written one ('executed' was never a proposal status).
  assert.equal((await service.c.store.list('proposal', demoScope)).filter(p => p.runId === run.id).length, 0);
  await decide(schedule.id, 'retire');
});

// @req FR-13 INV-02
test('a newer agent version pauses the schedule with update-available; the owner re-proposes', async () => {
  const { agent, id } = await live();
  const revised = await service.request(
    'POST',
    `/agents/${agent.id}/revisions`,
    tokens.admin,
    auth({ instructions: 'Answer in one short synthetic sentence.' }),
  );
  assert.equal(
    (
      await service.request(
        'POST',
        `/agents/${agent.id}/decision`,
        tokens.reviewer,
        auth({ decision: 'approve', expectedVersion: revised.body.version }),
      )
    ).status,
    200,
  );
  const listed = (await service.request('GET', '/schedules', tokens.employee)).body.find((s: any) => s.id === id);
  assert.equal(listed.updateAvailable, true);
  await due(id);
  await worker.tick();
  assert.equal((await head(id)).pauseReason, 'update-available');
  assert.equal((await trail('schedule.update-available', id)).length, 1);
  assert.equal((await firings(id)).length, 0);
  assert.equal((await decide(id, 'resume', 'employee')).status, 409);
  const next = await service.request('POST', `/schedules/${id}/revisions`, tokens.employee, auth({ agentVersion: 2 }));
  assert.equal(next.status, 200, JSON.stringify(next.body));
  assert.equal((await decide(id, 'approve', 'employee', 2)).status, 403);
  assert.equal((await decide(id, 'approve', 'reviewer', 2)).status, 200);
  const after = await head(id);
  assert.equal(after.status, 'active');
  assert.equal(after.approvedVersion, 2);
  await decide(id, 'retire', 'reviewer', 2);
});

// @req FR-13 FR-02
test('a deactivated owner pauses the schedule; a new owner must re-propose', async () => {
  const { id } = await live();
  const user = (await service.c.store.get('user', 'employee', demoScope))!;
  await service.c.store.put('user', { ...user, active: false }, demoScope);
  await due(id);
  await worker.tick();
  assert.equal((await head(id)).pauseReason, 'owner-left');
  assert.equal((await firings(id)).length, 0);
  assert.equal((await decide(id, 'resume', 'admin')).status, 409);
  await service.c.store.put('user', { ...user, active: true }, demoScope);
  const revised = await service.request('POST', `/schedules/${id}/revisions`, tokens.reviewer, auth());
  assert.equal(revised.status, 200, JSON.stringify(revised.body));
  assert.equal((await decide(id, 'approve', 'reviewer', 2)).status, 403);
  assert.equal((await decide(id, 'approve', 'admin', 2)).status, 200);
  const owned = await head(id);
  assert.equal(owned.ownerId, 'reviewer');
  assert.equal(owned.status, 'active');
  await decide(id, 'retire', 'admin', 2);
});

// @req FR-13 M4-4
test('an expired delegation pauses the schedule', async () => {
  const { id } = await live({ delegationDays: 1 });
  clock = Date.now() + 2 * 86_400_000;
  await worker.tick();
  assert.equal((await head(id)).pauseReason, 'delegation');
  clock = Date.now();
  await decide(id, 'retire');
});

// @req FR-13
test('consecutive failures pause the schedule', async () => {
  const { id } = await live();
  for (let round = 1; round <= 3; round++) {
    await due(id);
    await worker.tick();
    const row = (await firings(id)).find(item => !item.settled)!;
    const finished = await untilTerminal(service, tokens.employee, row.runId);
    await service.c.store.put(
      'run',
      { ...(await service.c.store.get('run', finished.id, demoScope)), status: 'failed' },
      demoScope,
    );
    await worker.tick();
    assert.equal((await head(id)).consecutiveFailures, round);
  }
  const stopped = await head(id);
  assert.equal(stopped.status, 'paused');
  assert.equal(stopped.pauseReason, 'failures');
  assert.equal((await trail('schedule.paused', id)).at(-1)!.data.reason, 'failures');
});

// @req FR-13 INV-11
test('a hosted firing without budget room is skipped, not run', async () => {
  const agent = await mkAgent({ model: 'deepseek' });
  const proposed = await propose(agent);
  assert.equal(proposed.status, 200, JSON.stringify(proposed.body));
  await decide(proposed.body.id, 'approve');
  await due(proposed.body.id);
  await worker.tick();
  const rows = await firings(proposed.body.id);
  assert.equal(rows[0].outcome, 'skipped');
  assert.match(rows[0].reason, /budget/);
  assert.equal(
    (await service.c.store.list('run', demoScope)).some(run => run.schedule?.id === proposed.body.id),
    false,
  );
  await decide(proposed.body.id, 'retire');
});

// @req FR-13 INV-01
test('schedules stay inside their workspace', async () => {
  const { id } = await live();
  assert.deepEqual((await service.request('GET', '/schedules', betaAdmin)).body, []);
  assert.equal((await service.request('GET', `/schedules/${id}/firings`, betaAdmin)).status, 404);
  assert.equal(
    (
      await service.request(
        'POST',
        `/schedules/${id}/decision`,
        betaAdmin,
        auth({ decision: 'retire', expectedVersion: 1, password: betaPassword }),
      )
    ).status,
    404,
  );
  assert.equal(
    (await service.request('POST', '/schedules', betaAdmin, { ...draft({ id }), password: betaPassword })).status,
    404,
  );
  assert.equal((await service.request('GET', '/schedule-settings', betaAdmin)).body.delegationMaxDays, 90);
  await decide(id, 'retire');
});
