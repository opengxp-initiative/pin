import { configFromEnv, egressProbe } from './config.ts';
import { isolationFacts, isolationProblems } from './isolation.ts';
import { ExtractServer } from './server.ts';

// Entry of the extraction worker container (deploy/Dockerfile.extract).
//   node main.js               serve the internal API
//   node main.js --self-check  print the isolation self-report; exit 1 on any violation (CI container probe)
if (process.argv.includes('--self-check')) {
  const facts = await isolationFacts(egressProbe(process.env));
  const found = isolationProblems(facts);
  console.log(JSON.stringify({ facts, violations: found }, null, 2));
  process.exit(found.length ? 1 : 0);
}

const server = new ExtractServer(configFromEnv(process.env));
const port = await server.listen();
console.log(JSON.stringify({ msg: 'pin-extract listening', port }));
for (const signal of ['SIGTERM', 'SIGINT']) process.on(signal, () => void server.close().then(() => process.exit(0)));
