// Shared esbuild settings for the server bundle (scripts/build-server.mjs) and the parser-isolation check
// (tests/extract-isolation.test.ts). Workspace packages (@pin/*) are inlined; every npm dependency stays external so
// the Pi SDK patch and prod `npm ci --omit=dev` apply unchanged.
import { readFile } from 'node:fs/promises';
import { relative } from 'node:path';

/** Untrusted-document parsers that run only in the extraction worker (apps/extract), never in the server. */
export const forbiddenParsers = ['pdf-parse', 'pdfjs-dist', 'mammoth'];

const external = {
  name: 'external-npm',
  setup(b) {
    b.onResolve({ filter: /^[^./]/ }, args => {
      if (args.path.startsWith('node:') || args.path.startsWith('@pin/') || args.path.startsWith('@opengxp/')) return;
      return { path: args.path, external: true };
    });
  },
};

// Bundling moves code away from its source file, which breaks `new URL('../x', import.meta.url)` lookups
// (migrations, demo fixtures). Pin each module's import.meta.url to its repo-relative source path under the cwd.
const sourceUrl = {
  name: 'source-url',
  setup(b) {
    b.onLoad({ filter: /\.ts$/ }, async args => {
      const source = await readFile(args.path, 'utf8');
      if (!source.includes('import.meta.url')) return;
      const at = JSON.stringify(relative(process.cwd(), args.path));
      const contents = source.replaceAll('import.meta.url', `('file://' + process.cwd() + '/' + ${at})`);
      return { contents, loader: 'ts' };
    });
  },
};

export const serverBuildOptions = {
  entryPoints: [
    'apps/server/src/index.ts',
    'deploy/migrate.ts',
    'scripts/demo-seed.ts',
    'scripts/qualify-installation.ts',
    'scripts/rotate-kek.ts',
    'scripts/verify-trail.ts',
  ],
  outdir: 'dist',
  outbase: '.',
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node24',
  sourcemap: 'linked',
  metafile: true,
  plugins: [external, sourceUrl],
};

/** Every import of a forbidden parser (or a subpath of one) in the bundle, as "output -> import". */
export function parserImports(metafile) {
  const forbidden = path => forbiddenParsers.some(name => path === name || path.startsWith(name + '/'));
  const found = [];
  for (const [output, meta] of Object.entries(metafile.outputs))
    for (const entry of meta.imports) if (forbidden(entry.path)) found.push(`${output} -> ${entry.path}`);
  for (const [input, meta] of Object.entries(metafile.inputs))
    if (input.includes('node_modules/') && forbiddenParsers.some(name => input.includes(`node_modules/${name}/`)))
      found.push(`inlined ${input}`);
  return found;
}
