import { test } from 'node:test';
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildReport, writeReport } from '../scripts/traceability.ts';
import { checkTraceability, loadRegistry, rustTestNames, type Registry } from '../scripts/traceability/registry.ts';
import { joinResults, parseCargo, parseJunit, requirementRows } from '../scripts/traceability/results.ts';
import { scanSource, scanTests, testFiles } from '../scripts/traceability/tags.ts';
import { crateGroup, rustCrates, rustTagProblems, scanRust, scanRustSource } from '../scripts/traceability/rust.ts';
import { renderHtml, renderSummary } from '../scripts/traceability/render.ts';

const registry = (risk: 'high' | 'low' = 'high', rust?: string[]): Registry => ({
  version: 1,
  riskClasses: { high: '', medium: '', low: '' },
  requirements: [
    { id: 'INV-01', group: 'invariant', title: 'A', statement: 's', clauses: ['c'], risk, rationale: 'r', rust },
    { id: 'FR-01', group: 'feature', title: 'B', statement: 's', clauses: ['c'], risk: 'low', rationale: 'r' },
  ],
});

// Sample test source; kept outside tests/*.test.ts so the repository check does not scan it.
const source = readFileSync(new URL('./fixtures/traceability-sample.txt', import.meta.url), 'utf8');

// @req FR-28
test('comments, disabled tests and placeholders cannot supply the only high-risk coverage', () => {
  for (const disabled of [
    "test.skip('case', () => {})",
    "test.todo('case', () => {})",
    "test('case', { skip: true }, () => {})",
    "test('case', { todo: 'later' }, () => {})",
    "test('case')",
    "test('case', { timeout: 500 })",
    "/*\n// @req INV-01\ntest('case', () => {})\n*/",
  ]) {
    const tests = scanSource('tests/x.test.ts', '// @req INV-01\n' + disabled);
    assert.deepEqual(
      checkTraceability(registry(), tests, new Set()),
      ['INV-01 (A) is high risk and has no test'],
      disabled,
    );
  }
});

// @req FR-28
test('traceability runs future packages and writes a report without losing a failing suite exit', async t => {
  // Keep the fixture under the installed tsx loader without changing the source checkout's Git status.
  await mkdir('.cache', { recursive: true });
  const root = await mkdtemp(join(process.cwd(), '.cache', 'trace-test-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const dir of ['docs/qualification', 'tests', 'packages/future/tests'])
    await mkdir(join(root, dir), { recursive: true });
  await writeFile(join(root, 'docs/qualification/requirements.json'), JSON.stringify(registry()));
  await writeFile(
    join(root, 'tests/failure.test.ts'),
    "import { test } from 'node:test';\n// @req INV-01\ntest('fixture', () => { throw Error('synthetic'); });\n",
  );
  await writeFile(
    join(root, 'packages/future/tests/ready.test.ts'),
    "import { test } from 'node:test';\n// @req FR-01\ntest('ready', () => {});\n",
  );
  const { NODE_TEST_CONTEXT, ...env } = process.env;
  const result = spawnSync(
    process.execPath,
    ['--import', 'tsx', join(process.cwd(), 'scripts/traceability.ts'), '--run'],
    {
      cwd: root,
      env,
      encoding: 'utf8',
    },
  );
  assert.equal(result.status, 1, result.stdout + result.stderr);
  const report = JSON.parse(await readFile(join(root, 'traceability/traceability.json'), 'utf8'));
  assert.deepEqual(
    report.requirements.map((r: any) => r.verdict),
    ['fail', 'pass'],
  );
  assert.deepEqual(await testFiles(root), ['packages/future/tests/ready.test.ts', 'tests/failure.test.ts']);
});

// @req FR-28
test('every test in the repository is tagged with known requirements and high-risk ones are tested', async () => {
  const root = process.cwd();
  const rust = await scanRust(root);
  const problems = checkTraceability(await loadRegistry(root), await scanTests(root), await rustTestNames(root), rust);
  assert.deepEqual(problems, []);
  assert.ok(rust.filter(t => t.crate === 'witness').length >= 20, 'the witness crates are scanned');
  assert.ok(rust.filter(t => t.crate === 'gateway').length >= 10, 'the gateway crate is scanned');
});

// @req FR-28
test('tags come from the comment block above each test; untagged, unknown and untested high risk are refused', () => {
  const tests = scanSource('tests/x.test.ts', source);
  assert.deepEqual(
    tests.map(t => [t.line, t.title, t.tags.join(' '), t.skip]),
    [
      [3, 'first title', 'INV-01 FR-01', false],
      [6, 'wrapped title', 'FR-01', false],
      [12, '${n}: looped', 'INV-01', false],
      [14, 'untagged', '', false],
      [16, 'unknown tag', 'FR-99', true],
    ],
  );
  const problems = checkTraceability(registry(), tests, new Set());
  assert.deepEqual(problems, [
    'tests/x.test.ts:14 "untagged" has no // @req tag',
    'tests/x.test.ts:16 "unknown tag" has unknown requirement tag FR-99',
  ]);
  const untested = checkTraceability(registry(), tests.slice(1, 2), new Set());
  assert.deepEqual(untested, ['INV-01 (A) is high risk and has no test']);
  assert.deepEqual(checkTraceability(registry('high', ['real_fn']), tests.slice(1, 2), new Set(['real_fn'])), []);
  assert.deepEqual(checkTraceability(registry('high', ['missing_fn']), tests.slice(1, 2), new Set()), [
    'Registry: INV-01 cites Rust test missing_fn, which does not exist',
  ]);
  assert.deepEqual(checkTraceability(registry('low'), tests.slice(1, 2), new Set()), []);
});

// @req FR-28 FR-37
test('gateway tests, async ones included, need /// @req tags and join their requirement rows in their own column', () => {
  const rust = [
    '/// @req INV-01',
    '#[tokio::test]',
    'async fn tagged_async() {}',
    '',
    '#[test]',
    'fn untagged() {}',
    '',
    '/// Doc text first.',
    '/// @req FR-99',
    '#[test]',
    '#[ignore]',
    'fn unknown() {}',
  ].join('\n');
  const tests = scanRustSource('gateway', 'crates/pin-gateway/tests/a.rs', rust);
  assert.deepEqual(
    tests.map(t => [t.line, t.name, t.tags.join(' ')]),
    [
      [2, 'tagged_async', 'INV-01'],
      [5, 'untagged', ''],
      [10, 'unknown', 'FR-99'],
    ],
  );
  assert.deepEqual(rustTagProblems(tests, new Set(['INV-01', 'FR-01'])), [
    'crates/pin-gateway/tests/a.rs:5 fn untagged has no /// @req tag',
    'crates/pin-gateway/tests/a.rs:10 fn unknown has unknown requirement tag FR-99',
  ]);
  assert.equal(crateGroup('pin-gateway'), 'gateway');
  // High-risk INV-01 has no node test here, but its tagged gateway test counts, and its result is the gateway's.
  assert.deepEqual(checkTraceability(registry(), [], new Set(), tests.slice(0, 1)), []);
  const cargo = parseCargo('test tagged_async ... ok\n', 'gateway');
  const rows = requirementRows(registry(), [], cargo, tests.slice(0, 1));
  assert.deepEqual(rows[0].rustResults, [{ name: 'tagged_async', status: 'pass', crate: 'gateway' }]);
  assert.equal(rows[0].verdict, 'pass');
  assert.match(
    renderHtml({ generatedAt: 'now', environment: {}, problems: [], rows, results: [], unmatched: [], rust: cargo }),
    /<th>Rust \(pin-gateway\)<\/th>/,
  );
});

const junit = `<?xml version="1.0" encoding="utf-8"?>
<testsuites>
  <testcase name="first title" time="0.1" classname="test" file="/ci/repo/tests/x.test.ts"/>
  <testcase name="wrapped title" time="0.1" classname="test" file="/ci/repo/tests/x.test.ts" failure="boom">
    <failure type="testCodeFailure" message="boom">boom</failure>
  </testcase>
  <testcase name="a: looped" time="0.1" classname="test" file="/ci/repo/tests/x.test.ts"/>
  <testcase name="b: looped" time="0.1" classname="test" file="/ci/repo/tests/x.test.ts"/>
  <testcase name="unknown tag" time="0" classname="test" file="/ci/repo/tests/x.test.ts"><skipped type="skipped" message="true"/></testcase>
  <testcase name="stray &amp; new by scim:&lt;client>" time="0" classname="test" file="/ci/repo/tests/other.test.ts"/>
</testsuites>`;

// @req FR-28
test('JUnit results join to tagged tests, including looped titles, and roll up per requirement', () => {
  const cases = parseJunit(junit);
  assert.equal(cases.length, 6);
  assert.equal(cases[5].name, 'stray & new by scim:<client>');
  const { results, unmatched } = joinResults(scanSource('tests/x.test.ts', source), cases);
  assert.deepEqual(
    results.map(r => [r.title, r.status, r.cases.length]),
    [
      ['first title', 'pass', 1],
      ['wrapped title', 'fail', 1],
      ['${n}: looped', 'pass', 2],
      ['untagged', 'not-run', 0],
      ['unknown tag', 'skip', 1],
    ],
  );
  assert.deepEqual(
    unmatched.map(c => c.name),
    ['stray & new by scim:<client>'],
  );
  const rows = requirementRows(registry(), results, []);
  assert.deepEqual(
    rows.map(r => [r.id, r.verdict]),
    [
      ['INV-01', 'pass'],
      ['FR-01', 'fail'],
    ],
  );
});

// @req FR-28
test('a file that fails to load fails all its tests, and cargo results feed Rust-verified requirements', () => {
  const broken = parseJunit(
    '<testcase name="/ci/repo/tests/x.test.ts" file="/ci/repo/tests/x.test.ts" failure="test failed"></testcase>',
  );
  const { results } = joinResults(scanSource('tests/x.test.ts', source), broken);
  assert.ok(results.every(r => r.status === 'fail'));
  const rust = parseCargo('test tests::real_fn ... ok\ntest real_service_tests::other ... ignored\n');
  assert.deepEqual(rust, [
    { name: 'real_fn', status: 'pass', crate: 'desktop' },
    { name: 'other', status: 'ignored', crate: 'desktop' },
  ]);
  const rows = requirementRows(registry('high', ['real_fn', 'other']), [], rust);
  assert.equal(rows[0].verdict, 'pass');
  assert.equal(requirementRows(registry('high', ['absent']), [], rust)[0].verdict, 'not-run');
});

const rustSource = `
/// Checks one thing.
/// @req INV-01 FR-01
#[test]
fn tagged() {}

#[test]
#[ignore]
fn untagged() {}

proptest! {
    /// @req FR-99
    #[test]
    fn unknown(x in 0u8..3) {}
}
mod more {
    // @req INV-01
    #[test]
    fn tagged() {}
}
`;

// @req FR-28 FR-36
test('Rust tests in tag-checked crates need /// @req tags; untagged, unknown and repeated names are refused', () => {
  const tests = scanRustSource('witness', 'crates/x/src/lib.rs', rustSource);
  assert.deepEqual(
    tests.map(t => [t.line, t.name, t.tags.join(' ')]),
    [
      [4, 'tagged', 'INV-01 FR-01'],
      [7, 'untagged', ''],
      [13, 'unknown', 'FR-99'],
      [18, 'tagged', 'INV-01'],
    ],
  );
  assert.deepEqual(rustTagProblems(tests, new Set(['INV-01', 'FR-01'])), [
    'crates/x/src/lib.rs:7 fn untagged has no /// @req tag',
    'crates/x/src/lib.rs:13 fn unknown has unknown requirement tag FR-99',
    'crates/x/src/lib.rs:18 fn tagged repeats a test name in the witness crates',
  ]);
  // The desktop crate keeps the registry rule: its untagged tests are not refused.
  assert.deepEqual(rustTagProblems(scanRustSource('desktop', 'a.rs', rustSource), new Set()), []);
  // A tagged Rust test counts as the automated test of a high-risk requirement.
  const node = scanSource('tests/x.test.ts', source).slice(1, 2);
  assert.deepEqual(checkTraceability(registry(), node, new Set(), tests.slice(0, 1)), []);
  assert.deepEqual(checkTraceability(registry(), node, new Set(), tests.slice(1, 2)), [
    'crates/x/src/lib.rs:7 fn untagged has no /// @req tag',
    'INV-01 (A) is high risk and has no test',
  ]);
});

// @req FR-28 FR-36
test('cargo reports join per crate group and the matrix shows desktop and witness results separately', () => {
  const rustTests = scanRustSource('witness', 'crates/x/src/lib.rs', rustSource).slice(0, 1);
  const cargo = [
    ...parseCargo('test tests::real_fn ... ok\ntest tagged ... FAILED\n', 'desktop'),
    ...parseCargo('test tests::tagged ... ok\n', 'witness'),
  ];
  const rows = requirementRows(registry('high', ['real_fn']), [], cargo, rustTests);
  assert.deepEqual(rows[0].rustResults, [
    { name: 'real_fn', status: 'pass', crate: 'desktop' },
    { name: 'tagged', status: 'pass', crate: 'witness' },
  ]);
  assert.equal(rows[0].verdict, 'pass', 'the desktop crate failure of a same-named test is not the witness test');
  const report = { generatedAt: 'now', environment: {}, problems: [], rows, results: [], unmatched: [], rust: cargo };
  const html = renderHtml(report);
  assert.ok(html.includes('<th>Rust (desktop crate)</th>') && html.includes('<th>Rust (pin-chain, pin-witness)</th>'));
  assert.match(html, /Rust \(pin-chain, pin-witness\)<\/td>/);
  const summary = renderSummary(report);
  assert.match(summary, /Rust \(desktop crate\): 2 results · passed 1 · failed 1 · ignored 0\./);
  assert.match(summary, /Rust \(pin-chain, pin-witness\): 1 results · passed 1/);
});

// @req FR-28
test('a cargo report names a package or a crate group, and #[tokio::test] functions are scanned', () => {
  assert.equal(crateGroup('pin-chain'), 'witness');
  assert.equal(crateGroup('witness'), 'witness');
  assert.equal(crateGroup('desktop'), 'desktop');
  assert.equal(crateGroup('pin-unknown'), undefined);
  const source = '/// @req FR-36\n#[tokio::test(flavor = "multi_thread")]\nasync fn served() {}\n';
  const tests = scanRustSource('witness', 'crates/x/tests/a.rs', source);
  assert.deepEqual(
    tests.map(t => [t.line, t.name, t.tags.join(' ')]),
    [[2, 'served', 'FR-36']],
  );
});

// @req FR-28
test('the generator writes the HTML matrix, the JSON twin and the release summary with commit and environment', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pin-trace-'));
  try {
    const repoJunit = junit.replaceAll('/ci/repo/tests/x.test.ts', `${process.cwd()}/tests/iq-oq.test.ts`);
    await writeFile(join(dir, 'junit.xml'), repoJunit);
    await writeFile(join(dir, 'env.json'), JSON.stringify({ commit: 'abc123<script>', node: 'v24' }));
    const report = await buildReport({ junit: join(dir, 'junit.xml'), environment: join(dir, 'env.json') });
    await writeReport(report, join(dir, 'out'));
    const html = await readFile(join(dir, 'out', 'traceability.html'), 'utf8');
    assert.ok(html.includes('abc123&lt;script&gt;') && !html.includes('abc123<script>'), 'escaped');
    for (const id of ['INV-07', 'M3-2', 'FR-28']) assert.ok(html.includes(`id="${id}"`), id);
    const json = JSON.parse(await readFile(join(dir, 'out', 'traceability.json'), 'utf8'));
    assert.equal(json.environment.node, 'v24');
    assert.ok(json.requirements.find((r: any) => r.id === 'M2-2').gap);
    assert.ok(json.unmatched.length >= 1, 'results that match no tagged test are listed');
    const summary = await readFile(join(dir, 'out', 'test-summary.md'), 'utf8');
    assert.match(summary, /^# Pin test summary/);
    assert.match(summary, /\| high \| \d+ \|/);
    assert.match(summary, /M2-2 Unsupported or uncited claims flagged \(high\)/);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// @req FR-35
test('every member of the Rust workspace is scanned by a crate group, so a new crate cannot drop out silently', () => {
  const manifest = readFileSync(new URL('../crates/Cargo.toml', import.meta.url), 'utf8');
  const members = JSON.parse(manifest.match(/^members\s*=\s*(\[[^\]]*\])/m)![1]) as string[];
  const scanned = new Set(rustCrates.flatMap(group => group.roots));
  assert.ok(members.length > 0);
  for (const member of members) assert.ok(scanned.has(`crates/${member}`), `crates/${member} is in no crate group`);
});
