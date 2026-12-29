import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { checkTraceability, loadRegistry } from './traceability/registry.ts';
import { crateGroup, scanRust } from './traceability/rust.ts';
import { scanTests, testFiles } from './traceability/tags.ts';
import { joinResults, parseCargo, parseJunit, requirementRows } from './traceability/results.ts';
import { renderHtml, renderJson, renderSummary, type Environment, type Report } from './traceability/render.ts';

/**
 * Traceability matrix from tagged tests (docs/qualification/traceability.md).
 *
 *   node --import tsx scripts/traceability.ts --check
 *       Tag check only: every test tagged, every tag known, every high-risk requirement tested. Exit 1 on a problem.
 *   node --import tsx scripts/traceability.ts --junit test-report/junit.xml [--cargo [desktop=]desktop.cargo-test.txt]
 *       [--cargo pin-witness=pin-witness.cargo-test.txt ...] [--environment test-report/environment.json] [--out traceability]
 *       Writes traceability.html, traceability.json and test-summary.md from an existing node JUnit report.
 *       `--cargo` takes one `cargo test` output per crate, named by its package or its crate group in
 *       traceability/rust.ts (a bare path is the desktop crate); the matrix shows each group in its own column.
 *   node --import tsx scripts/traceability.ts --run [--out traceability]
 *       Runs the node suite with the JUnit reporter first (needs the test database, see the runbook).
 */
const root = process.cwd();

export async function buildReport(options: {
  junit?: string;
  cargo?: string | string[];
  environment?: string;
  root?: string;
}) {
  const base = options.root ?? root;
  const registry = await loadRegistry(base);
  const tests = await scanTests(base);
  const rustTests = await scanRust(base);
  const problems = checkTraceability(registry, tests, new Set(rustTests.map(t => t.name)), rustTests);
  const cases = options.junit ? parseJunit(await readFile(options.junit, 'utf8')) : [];
  const rust = await cargoResults([options.cargo ?? []].flat());
  const { results, unmatched } = joinResults(tests, cases);
  const report: Report = {
    generatedAt: new Date().toISOString(),
    environment: await environmentOf(base, options.environment),
    problems,
    rows: requirementRows(registry, results, rust, rustTests),
    results,
    unmatched,
    rust,
  };
  return report;
}

/** `crate=path` or a bare path (the desktop crate, as before). */
async function cargoResults(specs: string[]) {
  const all = [];
  for (const spec of specs) {
    const [name, path] = spec.includes('=') ? spec.split(/=(.*)/s, 2) : ['desktop', spec];
    const crate = crateGroup(name);
    if (!crate) throw new Error(`--cargo names unknown crate or crate group ${name}`);
    all.push(...parseCargo(await readFile(path, 'utf8'), crate));
  }
  return all;
}

export async function writeReport(report: Report, out: string) {
  await mkdir(out, { recursive: true });
  await writeFile(join(out, 'traceability.html'), renderHtml(report));
  await writeFile(join(out, 'traceability.json'), renderJson(report) + '\n');
  await writeFile(join(out, 'test-summary.md'), renderSummary(report));
}

async function environmentOf(base: string, file?: string): Promise<Environment> {
  if (file) return JSON.parse(await readFile(file, 'utf8'));
  const lock = await readFile(join(base, 'package-lock.json')).catch(() => undefined);
  return {
    commit: git(base, ['rev-parse', 'HEAD']),
    ref: git(base, ['rev-parse', '--abbrev-ref', 'HEAD']),
    dirty: git(base, ['status', '--porcelain']) ? 'yes' : 'no',
    node: process.version,
    platform: `${process.platform}-${process.arch}`,
    lockfile_sha256: lock ? createHash('sha256').update(lock).digest('hex') : 'unavailable',
  };
}

function git(cwd: string, args: string[]) {
  try {
    return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  } catch {
    return 'unavailable';
  }
}

async function runSuite(out: string) {
  await mkdir(out, { recursive: true });
  const junit = join(out, 'junit.xml');
  const args = ['--import', 'tsx', '--test', '--test-timeout=180000', '--test-force-exit', '--test-reporter=spec'];
  args.push('--test-reporter-destination=stdout', '--test-reporter=junit', `--test-reporter-destination=${junit}`);
  const files = await testFiles(root);
  if (!files.length) throw new Error('No Node tests found');
  const run = spawnSync(process.execPath, [...args, ...files], { stdio: 'inherit', cwd: root });
  if (run.error) throw run.error;
  if (run.signal) throw new Error(`Node tests terminated by ${run.signal}`);
  return { junit, failed: run.status !== 0 };
}

async function main() {
  const { values } = parseArgs({
    options: {
      check: { type: 'boolean' },
      run: { type: 'boolean' },
      junit: { type: 'string' },
      cargo: { type: 'string', multiple: true },
      environment: { type: 'string' },
      out: { type: 'string', default: 'traceability' },
    },
  });
  const out = resolve(root, values.out!);
  const run = values.run ? await runSuite(out) : undefined;
  const junit = run?.junit ?? values.junit;
  const report = await buildReport({ junit, cargo: values.cargo, environment: values.environment });
  for (const problem of report.problems) process.stderr.write(`traceability: ${problem}\n`);
  if (!values.check) {
    await writeReport(report, out);
    process.stdout.write(`Wrote ${out}/traceability.html, traceability.json and test-summary.md\n`);
  } else if (!report.problems.length) process.stdout.write('traceability: tags clean\n');
  process.exitCode = report.problems.length || run?.failed ? 1 : 0;
}

if (process.argv[1]?.endsWith('traceability.ts')) await main();
