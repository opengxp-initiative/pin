// Bundles the extraction worker (apps/extract) into dist/: the HTTP entry and the parse-thread entry, which must stay
// separate files because each parse runs in its own worker thread. pdf-parse and mammoth stay external and come from
// `npm ci --omit=dev --workspace @pin/extract` in deploy/Dockerfile.extract.
import { build } from 'esbuild';

await build({
  entryPoints: ['apps/extract/src/main.ts', 'apps/extract/src/parse-thread.ts'],
  outdir: 'dist',
  outbase: '.',
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node24',
  sourcemap: 'linked',
  packages: 'external',
  logLevel: 'info',
});
