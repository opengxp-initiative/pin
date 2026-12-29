import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { rustTagProblems, type RustTest } from './rust.ts';
import type { TaggedTest } from './tags.ts';

export { rustTestNames } from './rust.ts';

export type Risk = 'high' | 'medium' | 'low';

export interface Requirement {
  id: string;
  group: 'invariant' | 'milestone' | 'feature';
  title: string;
  statement: string;
  clauses: string[];
  risk: Risk;
  rationale: string;
  /** Rust test functions (desktop crate) that verify this requirement; tag-checked crates use `/// @req` instead. */
  rust?: string[];
  /** How the requirement is verified when no automated test can (hardware, signing, deployment). */
  manual?: string;
  /** A known shortfall the matrix must show next to the tests. */
  gap?: string;
}

export interface Registry {
  version: number;
  riskClasses: Record<Risk, string>;
  requirements: Requirement[];
}

export const registryPath = 'docs/qualification/requirements.json';
const ID = /^(INV-\d{2}|M[0-5]-\d+|FR-\d{2})$/;

export async function loadRegistry(root: string): Promise<Registry> {
  return JSON.parse(await readFile(join(root, registryPath), 'utf8'));
}

/**
 * The gate the brief asks for. Empty means: every test is tagged, every tag is a known requirement, and every
 * high-risk requirement has at least one automated test (node, a tagged Rust test, or a Rust test the registry names).
 */
export function checkTraceability(
  registry: Registry,
  tests: TaggedTest[],
  rust: Set<string>,
  rustTests: RustTest[] = [],
): string[] {
  const problems = registryProblems(registry, rust);
  const known = new Set(registry.requirements.map(r => r.id));
  for (const t of tests) {
    const where = `${t.file}:${t.line} "${t.title}"`;
    if (!t.tags.length) problems.push(`${where} has no // @req tag`);
    for (const tag of t.tags) if (!known.has(tag)) problems.push(`${where} has unknown requirement tag ${tag}`);
  }
  problems.push(...rustTagProblems(rustTests, known));
  const tagged = new Set([...tests.filter(t => !t.skip), ...rustTests].flatMap(t => t.tags));
  for (const r of registry.requirements)
    if (r.risk === 'high' && !tagged.has(r.id) && !(r.rust ?? []).length)
      problems.push(`${r.id} (${r.title}) is high risk and has no test`);
  return problems;
}

function registryProblems(registry: Registry, rust: Set<string>) {
  const problems: string[] = [];
  const seen = new Set<string>();
  for (const r of registry.requirements) {
    if (!ID.test(r.id)) problems.push(`Registry: malformed id ${r.id}`);
    if (seen.has(r.id)) problems.push(`Registry: duplicate id ${r.id}`);
    seen.add(r.id);
    if (!['high', 'medium', 'low'].includes(r.risk)) problems.push(`Registry: ${r.id} has risk ${r.risk}`);
    if (!r.statement || !r.clauses?.length || !r.rationale) problems.push(`Registry: ${r.id} is incomplete`);
    for (const name of r.rust ?? [])
      if (!rust.has(name)) problems.push(`Registry: ${r.id} cites Rust test ${name}, which does not exist`);
  }
  return problems;
}
