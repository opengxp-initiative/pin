import { glob, readFile } from 'node:fs/promises';
import { join, relative } from 'node:path';
import ts from 'typescript';

/**
 * Requirement tags on tests. Convention: a `// @req ID [ID ...]` comment in the comment block directly above each
 * `test(` call, so titles stay readable. Several `@req` lines in one block add up.
 */
export type TaggedTest = { file: string; line: number; title: string; tags: string[]; skip: boolean };

const TAG_LINE = /^\s*\/\/\s*@req\s+(.+)$/;

/** Match package.json even when a new package adds its first test. */
export async function testFiles(root: string) {
  const files: string[] = [];
  for await (const file of glob(['tests/*.test.ts', 'packages/*/tests/*.test.ts'], { cwd: root }))
    files.push(file.replaceAll('\\', '/'));
  return files.sort();
}

export async function scanTests(root: string): Promise<TaggedTest[]> {
  const tests: TaggedTest[] = [];
  for (const file of await testFiles(root)) {
    if (file.startsWith('packages/example/')) continue; // The copy-me template runs but carries no requirement.
    tests.push(...scanSource(file, await readFile(join(root, file), 'utf8')));
  }
  return tests;
}

/** Every top-level or looped `test(` call with its title and the tags in the comment block above it. */
export function scanSource(file: string, source: string): TaggedTest[] {
  // Match TypeScript's line table, including raw separators in the chain conformance fixtures.
  const lines = source.split(/\r\n|[\r\n\u2028\u2029]/);
  const found: TaggedTest[] = [];
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest);
  function visit(node: ts.Node) {
    if (ts.isCallExpression(node)) {
      const call = node.expression;
      const name = ts.isPropertyAccessExpression(call) ? call.expression : call;
      const method = ts.isPropertyAccessExpression(call) ? call.name.text : '';
      if (ts.isIdentifier(name) && name.text === 'test' && ['', 'skip', 'only', 'todo'].includes(method)) {
        const index = tree.getLineAndCharacterOfPosition(node.getStart(tree)).line;
        const [label, options] = node.arguments;
        const title =
          label && ts.isStringLiteralLike(label)
            ? label.text
            : label && ts.isTemplateExpression(label)
              ? label.getText(tree).slice(1, -1)
              : '';
        const skip =
          method === 'skip' ||
          method === 'todo' ||
          !options ||
          (ts.isObjectLiteralExpression(options) && (node.arguments.length < 3 || disabled(options)));
        found.push({ file, line: index + 1, title, tags: tagsAbove(lines, index), skip });
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(tree);
  return found;
}

function disabled(options: ts.ObjectLiteralExpression) {
  return options.properties.some(
    p =>
      (ts.isPropertyAssignment(p) || ts.isShorthandPropertyAssignment(p)) &&
      (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name)) &&
      ['skip', 'todo'].includes(p.name.text) &&
      (ts.isShorthandPropertyAssignment(p) || p.initializer.kind !== ts.SyntaxKind.FalseKeyword),
  );
}

function tagsAbove(lines: string[], index: number) {
  const tags: string[] = [];
  for (let i = index - 1; i >= 0 && /^\s*\/\//.test(lines[i]); i--) {
    const match = TAG_LINE.exec(lines[i]);
    if (match) tags.unshift(...match[1].trim().split(/[\s,]+/));
  }
  return tags;
}

/** Matches a reported test name against a source title; `${...}` placeholders match any text. */
export function titleMatcher(title: string) {
  const parts = title.split(/\$\{[^}]*\}/).map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  return new RegExp(`^${parts.join('.*?')}$`, 's');
}

export const relativeTo = (root: string, path: string) => relative(root, path).split('\\').join('/');
