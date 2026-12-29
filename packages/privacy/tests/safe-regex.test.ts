import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  SafeRegex,
  defaultRules,
  describeFindings,
  patternProblem,
  rulesProblems,
  screen,
  type PatternRule,
  type Rules,
} from '../index.ts';

// SR-17: admin patterns run on RE2. Hostile shapes from the security review, on inputs that hang RegExp.
const hostile: [string, string][] = [
  ['(a|aa)+$', 'a'.repeat(40000) + 'b'],
  ['\\w*\\w*\\w*\\w*!', 'a'.repeat(40000)],
];

const pattern = (source: string, extra: Partial<PatternRule> = {}): PatternRule => ({
  id: 'study-x',
  label: 'Study X subject',
  kind: 'subject-id',
  pattern: source,
  ...extra,
});
const rules = (patterns: PatternRule[], extra: Partial<Rules> = {}): Rules => ({
  ...defaultRules(),
  patterns,
  ...extra,
});

// @req INV-10 INV-14
test('hostile admin patterns screen 40 000 characters in linear time', () => {
  for (const [source, input] of hostile) {
    assert.equal(patternProblem(source), null, source);
    const started = performance.now();
    const result = screen(input, rules([pattern(source)]));
    const elapsed = performance.now() - started;
    assert.equal(result.findings.length, 0);
    assert.ok(elapsed < 200, `${source} took ${elapsed.toFixed(0)} ms`);
  }
});

// @req INV-10 INV-14
test('match offsets are UTF-16 indices after non-ASCII text, so masking cuts the right span', () => {
  const text = 'Prüfärztin 😀 Müller: Proband XS-2031-007, dann 日本 xs-2031-008.';
  const r = rules([pattern('\\b(XS-\\d{4}-\\d{3})\\b', { action: 'mask' })]);
  const native = [...text.matchAll(/\b(XS-\d{4}-\d{3})\b/dgiu)].map(m => m.indices![1]);
  const result = screen(text, r);
  assert.deepEqual(
    result.findings.map(f => [f.start, f.end]),
    native,
  );
  assert.equal(result.masked, 'Prüfärztin 😀 Müller: Proband [SUBJECT_1], dann 日本 [SUBJECT_2].');
});

// @req INV-10 INV-14
test('case-insensitive and Unicode classes behave as with the giu flags', () => {
  const re = SafeRegex.compile('ärztin\\s+\\p{Lu}\\p{L}+', { ignoreCase: true });
  assert.deepEqual([...re.spans('Die ÄRZTIN Özdemir kam')], [[4, 18]]);
  assert.equal(SafeRegex.compile('\\u00e4').test('ä'), true);
  assert.equal(SafeRegex.compile('(?<id>XS)-\\d').test('XS-1'), true);
  // Without a capture group the whole match is the span.
  assert.deepEqual([...SafeRegex.compile('L\\d{4}').spans('Charge L2209')], [[7, 12]]);
});

// @req INV-10 INV-14
test('lookaround and backreferences are refused with a message the admin can act on', () => {
  const cases: [string, string][] = [
    ['(?=\\d)XS', 'lookahead'],
    ['XS(?!-0)', 'lookahead'],
    ['(?<=ID )XS', 'lookbehind'],
    ['(?<!\\p{L})XS', 'lookbehind'],
    ['(XS)-\\1', 'backreference'],
    ['(?<p>XS)-\\k<p>', 'backreference'],
  ];
  for (const [source, feature] of cases) {
    const problem = patternProblem(source)!;
    assert.match(problem, new RegExp(`cannot run in linear time \\(${feature}\\); rewrite it without it`), source);
  }
  // A backslash-digit inside a class is not a backreference; [\1] is still refused, as invalid.
  assert.doesNotMatch(SafeRegex.problem('[\\1]') ?? '', /linear time/);
  assert.match(patternProblem('(')!, /not a valid regular expression \(missing closing \)\)/);
  assert.match(patternProblem('\\p{Script=Greek}')!, /not a valid regular expression/);
});

// @req INV-10 INV-14
test('program size is bounded per pattern and per rule set', () => {
  assert.match(patternProblem('\\w{1,150}\\d{1,150}')!, /too complex \(\d+ steps, limit 200\)/);
  const many = Array.from({ length: 20 }, (_, i) =>
    pattern(`(?:patient|subject)\\s*(?:id|no)\\s*:?\\s*(XS${i}-[A-Z0-9-]{4,16})`, { id: `study-${i}` }),
  );
  assert.ok(many.every(p => patternProblem(p.pattern) === null));
  assert.ok(rulesProblems(rules(many)).some(p => /too complex together \(\d+ steps, limit 1000\)/.test(p)));
  assert.deepEqual(rulesProblems(rules(many.slice(0, 3))), []);
});

// @req INV-10 INV-14
test('a stored pattern RE2 cannot run blocks the whole text instead of letting it through', () => {
  // Saved before SR-17, when RegExp accepted lookahead; a term finding must not displace the block.
  const r = rules([pattern('(?=XS)XS-\\d+', { action: 'mask' })], {
    terms: [{ term: 'Nachtigall', category: 'project', action: 'warn' }],
  });
  const text = 'Projekt Nachtigall, Proband XS-2031-007';
  const plain = screen(text, r);
  assert.equal(plain.decision, 'block');
  assert.deepEqual(
    plain.findings.map(f => [f.start, f.end, f.unevaluated]),
    [[0, text.length, true]],
  );
  assert.equal(plain.masked, '[SUBJECT_1]');
  assert.match(describeFindings(plain.findings), /custom pattern "Study X subject" could not check/);
  assert.equal(screen(text, r, { profile: 'ordinary', location: 'hosted' }).decision, 'block');
  // Private routes cap every finding at warn unless strictPrivate is set, so the user still sees it.
  assert.equal(screen(text, r, { profile: 'ordinary', location: 'private' }).decision, 'warn');
  const strict = { ...r, policy: { ...r.policy, strictPrivate: true } };
  assert.equal(screen(text, strict, { profile: 'ordinary', location: 'private' }).decision, 'block');
  // A kind the admin switched off stays off; empty text has nothing to hold back.
  assert.equal(
    screen(text, { ...r, patterns: [pattern('(?=XS)XS')], kindActions: { 'subject-id': 'allow' } }).findings.length,
    1,
  );
  assert.deepEqual(screen('', r).findings, []);
});
