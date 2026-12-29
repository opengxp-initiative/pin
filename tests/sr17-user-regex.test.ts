import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { TestService } from './harness.ts';
import { demoScope } from '../apps/server/src/store.ts';
import { caseChecks, scoreCase } from '../apps/server/src/qualification-checks.ts';

// SR-17: privacy patterns and qualification-check regexes are user input. They run on RE2 (linear time);
// what RE2 cannot run is refused when saved, and fails closed when it was stored before.
let service: TestService;
let tokens: Record<string, string>;

const hostile: [string, string][] = [
  ['(a|aa)+$', 'a'.repeat(40000) + 'b'],
  ['\\w*\\w*\\w*\\w*!', 'a'.repeat(40000)],
];

before(async () => {
  service = await TestService.start();
  tokens = { admin: await service.login('admin'), employee: await service.login('employee') };
  await service.enableTestModel(tokens.admin);
});
after(() => service.close());

const call = (method: string, path: string, who: string, body?: unknown) =>
  service.request(method, path, tokens[who], body);

const rules = (patterns: unknown[]) => ({
  policy: {
    matrix: { ordinary: { hosted: 'warn', private: 'warn' }, controlled: { hosted: 'mask', private: 'warn' } },
    strictPrivate: false,
  },
  kindActions: {},
  terms: [],
  patterns,
});
const subject = (pattern: string, id = 'study-x') => ({ id, label: 'Study X subject', kind: 'subject-id', pattern });
const save = (patterns: unknown[]) =>
  call('PUT', '/privacy/screening', 'admin', {
    rules: rules(patterns),
    reason: 'SR-17 pattern test',
    password: service.password,
  });

// @req INV-10 INV-14
test('privacy patterns with lookaround or backreferences are refused at save time', async () => {
  for (const [pattern, feature] of [
    ['(?=\\d)XS-\\d+', 'lookahead'],
    ['(?<!\\p{L})XS-\\d+', 'lookbehind'],
    ['(XS)-\\d+-\\1', 'backreference'],
  ]) {
    const refused = await save([subject(pattern)]);
    assert.equal(refused.status, 400, pattern);
    assert.equal(
      refused.body.error,
      `Pattern study-x: This pattern uses a feature Pin cannot run in linear time (${feature}); rewrite it without it`,
    );
  }
});

// @req INV-10 INV-14
test('hostile privacy patterns are saved and screen a 40 000-character run without hanging', async () => {
  const saved = await save(hostile.map(([pattern], i) => subject(pattern, `hostile-${i}`)));
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  for (const [, input] of hostile) {
    const started = performance.now();
    const run = await call('POST', '/runs', 'employee', { mode: 'chat', model: 'test', preset: 'general', input });
    assert.equal(run.status, 200, JSON.stringify(run.body));
    // RegExp needs minutes to forever here; the bound only proves the request was not stuck in matching.
    assert.ok(performance.now() - started < 5000);
  }
});

// @req INV-10 INV-14
test('a stored privacy pattern RE2 cannot run blocks hosted dispatch with a visible reason', async () => {
  const saved = await save([subject('\\bXS-\\d{4}\\b')]);
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  // Simulate a rule set saved before SR-17, when RegExp accepted lookahead.
  const record = (await service.c.store.get('privacy-screening', 'screening', demoScope))!;
  record.rules.patterns = [subject('(?=XS)XS-\\d{4}')];
  await service.c.store.put('privacy-screening', record, demoScope);
  const input = 'Bitte fasse den Verlauf zusammen.';
  const hosted = await call('POST', '/runs', 'employee', { mode: 'chat', model: 'deepseek', preset: 'general', input });
  assert.equal(hosted.status, 422, JSON.stringify(hosted.body));
  assert.match(hosted.body.error, /custom pattern "Study X subject" could not check/);
  // Private routes warn on every finding unless strictPrivate is set; the run goes ahead with the warning.
  const local = await call('POST', '/runs', 'employee', { mode: 'chat', model: 'test', preset: 'general', input });
  assert.equal(local.status, 200, JSON.stringify(local.body));
});

// @req INV-10 INV-14
test('qualification regexes RE2 cannot run are refused when a test set is frozen', async () => {
  const freeze = await call('POST', '/testsets', 'admin', {
    usecaseId: 'any-use-case',
    name: 'SR-17 checks',
    cases: [{ input: 'Q', expected: 'A', rubric: 'Matches', checks: { regex: '^(?!Error)SOP-\\d+' } }],
    reason: 'SR-17 regex test',
    password: service.password,
  });
  assert.equal(freeze.status, 400);
  assert.match(freeze.body.error, /cannot run in linear time \(lookahead\); rewrite it without it/);
});

// @req INV-10 INV-14
test('hostile qualification regexes score quickly; a frozen one RE2 cannot run fails the case visibly', () => {
  for (const [regex, input] of hostile) {
    assert.equal(caseChecks.safeParse({ regex }).success, true, regex);
    // Scoring reads the first 20 000 characters of an output; keep the non-matching tail inside them.
    const output = input.slice(-20000);
    const started = performance.now();
    const score = scoreCase(output, { regex });
    const elapsed = performance.now() - started;
    assert.equal(score.match, false);
    assert.ok(elapsed < 200, `${regex} took ${elapsed.toFixed(0)} ms`);
  }
  assert.equal(scoreCase('SOP-12', { regex: 'SOP-\\d+' }).passed, true);
  const frozen = scoreCase('SOP-12', { regex: '(?=SOP)SOP-\\d+' });
  assert.equal(frozen.passed, false);
  assert.equal(frozen.match, false);
  assert.match(frozen.error!, /^Regex check cannot run: .*lookahead/);
});
