import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * Rust tests in several crate roots, one matrix column per crate group. A group either requires a `/// @req ID [ID ...]`
 * doc-comment tag above every `#[test]` or `#[tokio::test]` (the `crates/` workspace: witness and gateway, like the
 * node suite) or, for the desktop crate, keeps the older rule: the registry's `rust` field names the functions and the
 * check confirms they exist.
 */
export type RustCrate = { name: string; label: string; roots: string[]; packages: string[]; requireTags: boolean };
export type RustTest = { crate: string; file: string; line: number; name: string; tags: string[] };

export const rustCrates: RustCrate[] = [
  {
    name: 'desktop',
    label: 'Rust (desktop crate)',
    roots: ['apps/desktop/src-tauri/src'],
    packages: ['desktop', 'pin-desktop'],
    requireTags: false,
  },
  {
    name: 'witness',
    label: 'Rust (pin-chain, pin-witness)',
    roots: ['crates/pin-chain', 'crates/pin-witness'],
    packages: ['pin-chain', 'pin-witness'],
    requireTags: true,
  },
  {
    name: 'gateway',
    label: 'Rust (pin-gateway)',
    roots: ['crates/pin-gateway'],
    packages: ['pin-gateway'],
    requireTags: true,
  },
];

const TEST_FN = /#\[(?:tokio::)?test(?:\([^)]*\))?\]\s*(?:#\[[^\]]*\]\s*)*(?:pub\s+)?(?:async\s+)?fn\s+(\w+)/g;
const TAG = /^\s*\/\/[/!]?\s*@req\s+(.+)$/;
const SKIP_DIRS = new Set(['target', 'fuzz', 'node_modules']);

/** Every `#[test]` function of every crate group, with the tags in the comment and attribute block above it. */
export async function scanRust(root: string, crates = rustCrates): Promise<RustTest[]> {
  const tests: RustTest[] = [];
  for (const crate of crates)
    for (const dir of crate.roots)
      for (const file of await rustFiles(join(root, dir)))
        tests.push(...scanRustSource(crate.name, `${dir}/${file}`, await readFile(join(root, dir, file), 'utf8')));
  return tests;
}

/** The crate group a `--cargo` report belongs to: a group name or one of its package names. */
export function crateGroup(name: string, crates = rustCrates) {
  return crates.find(c => c.name === name || c.packages.includes(name))?.name;
}

export function scanRustSource(crate: string, file: string, source: string): RustTest[] {
  const lines = source.split('\n');
  return [...source.matchAll(TEST_FN)].map(match => {
    const line = source.slice(0, match.index).split('\n').length;
    return { crate, file, line, name: match[1], tags: tagsAbove(lines, line - 1) };
  });
}

/** All test function names, across crates (the registry `rust` field may cite any of them). */
export async function rustTestNames(root: string) {
  return new Set((await scanRust(root)).map(t => t.name));
}

/** Tag problems for the crate groups that require tags; duplicate names would make cargo results ambiguous. */
export function rustTagProblems(tests: RustTest[], known: Set<string>, crates = rustCrates) {
  const problems: string[] = [];
  for (const crate of crates.filter(c => c.requireTags)) {
    const mine = tests.filter(t => t.crate === crate.name);
    const seen = new Set<string>();
    for (const t of mine) {
      const where = `${t.file}:${t.line} fn ${t.name}`;
      if (!t.tags.length) problems.push(`${where} has no /// @req tag`);
      for (const tag of t.tags) if (!known.has(tag)) problems.push(`${where} has unknown requirement tag ${tag}`);
      if (seen.has(t.name)) problems.push(`${where} repeats a test name in the ${crate.name} crates`);
      seen.add(t.name);
    }
  }
  return problems;
}

/** The comment, doc-comment and attribute lines directly above line `index` (the `#[test]` line). */
function tagsAbove(lines: string[], index: number) {
  const tags: string[] = [];
  for (let i = index - 1; i >= 0 && /^\s*(\/\/|#\[)/.test(lines[i]); i--) {
    const match = TAG.exec(lines[i]);
    if (match) tags.unshift(...match[1].trim().split(/[\s,]+/));
  }
  return tags;
}

async function rustFiles(dir: string, prefix = ''): Promise<string[]> {
  const entries = await readdir(join(dir, prefix), { withFileTypes: true }).catch(() => []);
  const files: string[] = [];
  for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const path = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory() && !SKIP_DIRS.has(entry.name)) files.push(...(await rustFiles(dir, path)));
    else if (entry.isFile() && entry.name.endsWith('.rs')) files.push(path);
  }
  return files;
}
