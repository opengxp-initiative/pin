// Bundles the server, migration runner, demo seed and the customer IQ/OQ runner into dist/ (settings in
// scripts/server-bundle.mjs). Run from the repository root; the image runs with WORKDIR /app laid out like the
// repository. The build fails if any document parser ends up in the bundle: those run only in the extraction worker.
import { build } from 'esbuild';
import { rmSync } from 'node:fs';
import { parserImports, serverBuildOptions } from './server-bundle.mjs';

rmSync('dist', { recursive: true, force: true });
const result = await build({ ...serverBuildOptions, logLevel: 'info' });
const found = parserImports(result.metafile);
if (found.length) {
  console.error(`Document parsers must not be imported by the server (invariant 10):\n  ${found.join('\n  ')}`);
  process.exit(1);
}
