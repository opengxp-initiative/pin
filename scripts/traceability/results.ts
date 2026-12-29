import { titleMatcher, type TaggedTest } from './tags.ts';
import type { Registry, Requirement } from './registry.ts';
import type { RustTest } from './rust.ts';

export type Status = 'pass' | 'fail' | 'skip' | 'not-run';
export type Case = { name: string; file: string; status: Status; seconds: number };
export type TestResult = TaggedTest & { status: Status; cases: Case[] };
/** One cargo result; `crate` is the crate group of rust.ts whose report it came from. */
export type RustResult = { name: string; status: Status | 'ignored'; crate: string };
export type Verdict = 'pass' | 'fail' | 'not-run' | 'manual' | 'untested';

const unescape = (text: string) =>
  text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&amp;/g, '&');

/** Node's JUnit reporter: one <testcase> per test with name, file and time; <failure> or <skipped> inside. */
export function parseJunit(xml: string): Case[] {
  const cases: Case[] = [];
  // Attribute values may contain an unescaped `>` (node escapes only `<`), so quoted values are matched whole.
  for (const match of xml.matchAll(/<testcase\b((?:[^>"]|"[^"]*")*?)(\/>|>([\s\S]*?)<\/testcase>)/g)) {
    const attrs = Object.fromEntries([...match[1].matchAll(/(\w+)="([^"]*)"/g)].map(a => [a[1], unescape(a[2])]));
    const body = match[3] ?? '';
    const failed = 'failure' in attrs || /<failure\b/.test(body) || /<error\b/.test(body);
    const status: Status = failed ? 'fail' : /<skipped\b/.test(body) ? 'skip' : 'pass';
    cases.push({ name: attrs.name ?? '', file: attrs.file ?? '', status, seconds: Number(attrs.time ?? 0) });
  }
  return cases;
}

/** `cargo test` output lines: `test path::name ... ok | FAILED | ignored`, from one crate group's report. */
export function parseCargo(text: string, crate = 'desktop'): RustResult[] {
  const results: RustResult[] = [];
  for (const match of text.matchAll(/^test (\S+) \.\.\. (ok|FAILED|ignored)/gm))
    results.push({
      name: match[1].split('::').at(-1)!,
      status: match[2] === 'ok' ? 'pass' : match[2] === 'FAILED' ? 'fail' : 'ignored',
      crate,
    });
  return results;
}

const inFile = (c: Case, file: string) => c.file === file || c.file.replaceAll('\\', '/').endsWith('/' + file);
// A file that fails to load is reported as one case named after the file itself.
const fileFailure = (c: Case) => c.status === 'fail' && c.name === c.file;

/** Joins the source tags with the reported cases. A looped test (template title) can match several cases. */
export function joinResults(tests: TaggedTest[], cases: Case[]) {
  const used = new Set<Case>();
  const results: TestResult[] = tests.map(test => {
    const pattern = titleMatcher(test.title);
    const mine = cases.filter(c => inFile(c, test.file) && !fileFailure(c) && pattern.test(c.name));
    mine.forEach(c => used.add(c));
    const broken = cases.some(c => inFile(c, test.file) && fileFailure(c));
    return { ...test, cases: mine, status: broken ? 'fail' : statusOf(mine.map(c => c.status)) };
  });
  const unmatched = cases.filter(c => !used.has(c) && !fileFailure(c));
  return { results, unmatched };
}

function statusOf(statuses: Status[]): Status {
  if (!statuses.length) return 'not-run';
  if (statuses.includes('fail')) return 'fail';
  if (statuses.every(s => s === 'skip')) return 'skip';
  return 'pass';
}

export type RequirementRow = Requirement & {
  tests: TestResult[];
  rustResults: RustResult[];
  verdict: Verdict;
};

/**
 * One row per requirement: its tests, Rust tests and an overall verdict. Rust tests come from the registry's `rust`
 * names (desktop crate) and from `/// @req` tags (tag-checked crates), each joined to its own crate's cargo report.
 */
export function requirementRows(
  registry: Registry,
  results: TestResult[],
  rust: RustResult[],
  rustTests: RustTest[] = [],
): RequirementRow[] {
  const result = (name: string, crate: string): RustResult =>
    rust.find(x => x.name === name && x.crate === crate) ?? { name, status: 'not-run', crate };
  return registry.requirements.map(r => {
    const tests = results.filter(t => t.tags.includes(r.id));
    const rustResults = [
      ...(r.rust ?? []).map(name => result(name, 'desktop')),
      ...rustTests.filter(t => t.tags.includes(r.id)).map(t => result(t.name, t.crate)),
    ];
    return { ...r, tests, rustResults, verdict: verdictOf(tests, rustResults, r) };
  });
}

function verdictOf(tests: TestResult[], rust: RustResult[], r: Requirement): Verdict {
  const statuses = [...tests.map(t => t.status), ...rust.map(x => x.status)];
  if (statuses.includes('fail')) return 'fail';
  if (statuses.includes('pass')) return 'pass';
  if (statuses.length) return 'not-run';
  return r.manual ? 'manual' : 'untested';
}

export function totals(results: TestResult[]) {
  const count = (s: Status) => results.filter(t => t.status === s).length;
  return {
    tests: results.length,
    pass: count('pass'),
    fail: count('fail'),
    skip: count('skip'),
    notRun: count('not-run'),
  };
}
