process.env.PIN_SCHEDULER = 'off';
process.env.PIN_NOTIFIER = 'off';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { TestService } from './harness.ts';
import { Demo } from '../scripts/demo/api.ts';
import { demoUsers, seedDemo } from '../scripts/demo/seed.ts';
import { emptyDirectory, retireAnchors } from '../scripts/demo/reset.ts';
import { kekProblem, parseArgs, resetRefusal, type Target } from '../scripts/demo/target.ts';

let service: TestService;
let demo: Demo;
let result: Awaited<ReturnType<typeof seedDemo>>;
const as = (user: string, path: string) => demo.as(user, 'GET', path);

before(async () => {
  service = await TestService.start();
  demo = new Demo((method, path, token, body) => service.request(method, path, token, body), service.password, {
    store: service.c.store,
    auth: service.c.auth,
    notifier: service.notifier,
  });
  result = await seedDemo(demo, service.password, {});
});
after(() => service.close());

// @req FR-27
test('the seed creates the people, duty roles, team and budget through the real routes', async () => {
  const users = await as('admin', '/users');
  assert.deepEqual(users.map((u: any) => u.id).sort(), [...demoUsers].sort());
  const roles = Object.fromEntries(users.map((u: any) => [u.id, u.roles ?? []]));
  assert.deepEqual([roles.pia, roles.lena], [['privacy'], ['legal']]);
  const budgets = await as('admin', '/admin/budgets');
  assert.equal(budgets.teams.length, 1);
  assert.equal(budgets.teams[0].capUsd, 1.5);
  assert.deepEqual(budgets.teams[0].memberIds, ['employee']);
});

// @req FR-27
test('the seed allows only the free test route when no key or local route is configured', async () => {
  assert.deepEqual(result.routes, ['test']);
  assert.deepEqual((await as('admin', '/policy')).models, ['test']);
});

// @req FR-27
test('policy defaults, glossary and a qualified use case with a retention period are in place', async () => {
  const retention = await as('admin', '/retention/policy');
  assert.equal(retention.version, 1);
  const screening = await as('admin', '/privacy/screening');
  assert.deepEqual(
    screening.rules.terms.map((t: any) => `${t.term}:${t.action}`),
    ['Project Falcon:block', 'SYN-COMPOUND-42:mask', 'Orion Pharma account:warn'],
  );
  const usecases = await as('admin', '/usecases');
  const mine = usecases.find((u: any) => u.name.startsWith('Synthetic SOP review') && u.status === 'approved');
  assert.equal(mine.retentionDays, 1825);
  assert.equal(mine.annex22.gmpCriticality, 'non-critical');
  const qualification = await as('admin', `/usecases/${mine.id}/qualification`);
  assert.deepEqual(
    qualification.openTriggers.filter((t: any) => t.status === 'open'),
    [],
  );
  assert.equal(qualification.reviews.length, 1);
});

// @req FR-27
test('two agents are approved, one is waiting, and the schedules are one active and one paused', async () => {
  const agents = await as('admin', '/agents');
  const byName = Object.fromEntries(agents.map((a: any) => [a.name, a.status]));
  assert.deepEqual(byName, {
    'SOP reviewer': 'approved',
    'Deviation summariser': 'approved',
    'Training-gap checker': 'proposed',
  });
  assert.ok(agents.every((a: any) => a.model === 'test'));
  const schedules = await as('admin', '/schedules');
  assert.deepEqual(schedules.map((s: any) => s.status).sort(), ['active', 'paused']);
});

// @req FR-27
test('one chat, two documents runs, one pending and one approved proposal, and notifications', async () => {
  const conversations = await as('employee', '/conversations');
  assert.equal(conversations.length, 3, 'one chat and two documents runs');
  const reviews = await as('reviewer', '/reviews');
  const states = reviews.proposals.map((p: any) => p.status).sort();
  assert.deepEqual(states, ['approved', 'pending']);
  const mine = await as('reviewer', '/notifications');
  assert.ok(mine.items.length >= 1, 'the reviewer has a waiting-approval notification');
  const events = await service.c.store.events('demo');
  assert.ok(events.some(e => e.type === 'demo.users-seeded'));
  assert.ok(events.every(e => !JSON.stringify(e.data ?? {}).includes(service.password)));
});

// @req FR-27
test('seeding twice is refused instead of duplicating the demo', async () => {
  await assert.rejects(seedDemo(demo, service.password, {}), /already has agents/);
});

const target = (overrides: Partial<Target> = {}): Target => ({
  kind: 'local',
  host: '127.0.0.1',
  port: 55433,
  database: 'pin',
  rootUrl: 'postgres://pin:x@127.0.0.1:55433/pin',
  appUrl: 'postgres://pin_app:y@127.0.0.1:55433/pin',
  bootstrapPassword: 'z',
  kekFile: '/nonexistent/kek',
  artifactDir: '/nonexistent/artifacts',
  ...overrides,
});

// @req FR-27
test('reset needs the exact database name, and anything but the local Mac database needs the opt-in', () => {
  const none = parseArgs(['--reset']);
  assert.match(resetRefusal(none, target(), {}) ?? '', /--yes-reset-demo pin/);
  const wrong = parseArgs(['--reset', '--yes-reset-demo', 'pi']);
  assert.match(resetRefusal(wrong, target(), {}) ?? '', /exactly/);
  const right = parseArgs(['--reset', '--yes-reset-demo', 'pin']);
  assert.equal(resetRefusal(right, target(), {}), undefined);
  const tunnel = target({ kind: 'tunnel', port: 55432 });
  assert.match(resetRefusal(right, tunnel, {}) ?? '', /PIN_DEMO_RESET_ALLOWED=1/);
  assert.equal(resetRefusal(right, tunnel, { PIN_DEMO_RESET_ALLOWED: '1' }), undefined);
  const remote = target({ kind: 'env', host: 'db.example.net' });
  assert.match(resetRefusal(right, remote, {}) ?? '', /PIN_DEMO_RESET_ALLOWED=1/);
  assert.throws(() => parseArgs(['--password', 'x']), /Unknown argument/);
});

// @req FR-27
test('a missing or wrongly sized KEK file stops the run', async () => {
  assert.match(kekProblem(target()) ?? '', /missing/);
  const dir = await mkdtemp(join(tmpdir(), 'pin-demo-kek-'));
  try {
    const kek = join(dir, 'kek');
    await writeFile(kek, 'short');
    assert.match(kekProblem(target({ kekFile: kek })) ?? '', /not 32 bytes/);
    await writeFile(kek, Buffer.alloc(32, 1));
    assert.equal(kekProblem(target({ kekFile: kek })), undefined);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// @req FR-27
test('emptying the artifact directory keeps the directory and refuses dangerous paths', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pin-demo-artifacts-'));
  try {
    await writeFile(join(dir, 'a'), 'x');
    await emptyDirectory(dir);
    assert.deepEqual(await readdir(dir), []);
    await assert.rejects(emptyDirectory('/'), /Refusing/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// @req FR-27 FR-04
test('a confirmed reset retires the old chain anchors instead of deleting them', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pin-demo-anchors-'));
  const previous = process.env.PIN_ANCHOR_DIR;
  process.env.PIN_ANCHOR_DIR = dir;
  try {
    await writeFile(join(dir, 'anchors.jsonl'), '{"seq":70}\n');
    await retireAnchors();
    assert.deepEqual(await readdir(dir), ['retired']);
    const retired = await readdir(join(dir, 'retired'));
    assert.equal(retired.length, 1);
    assert.match(retired[0], /^anchors-before-reset-.+\.jsonl$/);
    await retireAnchors(); // nothing left to retire: a no-op
    assert.equal((await readdir(join(dir, 'retired'))).length, 1);
  } finally {
    if (previous === undefined) delete process.env.PIN_ANCHOR_DIR;
    else process.env.PIN_ANCHOR_DIR = previous;
    await rm(dir, { recursive: true, force: true });
  }
});
