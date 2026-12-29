// Private Mac-only Pin service. Uses the local database from deploy/local-dev-db.sh and the
// owner's DGX Spark gateway over Tailscale. Nothing here is shared with the VPS demo.
import { readFileSync } from 'node:fs';

const values = readEnv('secrets/local.env');
const sparkKeyFile = 'secrets/spark-litellm';
readFileSync(sparkKeyFile); // fail early when the gateway key file is missing

Object.assign(process.env, {
  DATABASE_URL: `postgres://pin_app:${values.PIN_APP_DB_PASSWORD}@127.0.0.1:55433/pin`,
  PIN_BOOTSTRAP_PASSWORD: values.PIN_BOOTSTRAP_PASSWORD,
  PIN_ARTIFACT_DIR: 'var/local-artifacts',
  PIN_CONTENT_KEK_FILE: 'secrets/local-content-kek',
  PIN_FIXTURE_PORT: '3011',
  PIN_LOCAL_ENDPOINT: process.env.PIN_LOCAL_ENDPOINT ?? 'http://dgx-spark:4000/v1',
  PIN_LOCAL_MODEL: 'spark/default',
  PIN_LOCAL_CREDENTIAL_REF: 'spark-litellm',
  PIN_CREDENTIAL_FILE_SPARK_LITELLM: sparkKeyFile,
  // A secret without a host binding is never sent: bind the gateway key to the gateway host only.
  PIN_CREDENTIAL_HOSTS_SPARK_LITELLM: new URL(process.env.PIN_LOCAL_ENDPOINT ?? 'http://dgx-spark:4000/v1').hostname,
  // First seed only, and only on this private database: the owner approved this route for local development.
  PIN_LOCAL_APPROVED: '1',
  PIN_LOCAL_PROVENANCE:
    'Owner DGX Spark LiteLLM gateway over Tailscale; alias spark/default resolved on 2026-10-04 to DeepSeek-v4.1-Flash-EXL3 (EXL3) on the DGX engine at 127.0.0.1:8888. Mutable alias; weights not attested. Not on-device Mac inference.',
});

// PDF and DOCX are parsed in a separate worker process, never in this one (invariant 10).
const { ExtractWorkerProcess } = await import('./local-extract.ts');
const extractWorker = await ExtractWorkerProcess.start();
const { createServer } = await import('../apps/server/src/index.ts');
const { app } = await createServer();
await app.listen({ host: '127.0.0.1', port: Number(process.env.PORT ?? 3000) });
console.log(`Pin private local service: http://localhost:${process.env.PORT ?? 3000}`);
for (const signal of ['SIGTERM', 'SIGINT'])
  process.on(
    signal,
    () =>
      void app
        .close()
        .then(() => extractWorker.close())
        .then(() => process.exit(0)),
  );

function readEnv(file: string): Record<string, string> {
  return Object.fromEntries(
    readFileSync(file, 'utf8')
      .trim()
      .split('\n')
      .map(line => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]),
  );
}
