import { readFileSync } from 'node:fs';
const values = Object.fromEntries(
  readFileSync('secrets/deploy.env', 'utf8')
    .trim()
    .split('\n')
    .map(s => s.split('=')),
);
Object.assign(process.env, {
  DATABASE_URL: `postgres://pin_app:${values.PIN_APP_DB_PASSWORD}@127.0.0.1:55432/pin`,
  PIN_BOOTSTRAP_PASSWORD: values.PIN_BOOTSTRAP_PASSWORD,
  PIN_DEEPSEEK_KEY_FILE: 'secrets/deepseek',
  // Must be the same key the VPS uses when this process shares the VPS database through the tunnel.
  PIN_CONTENT_KEK_FILE: 'secrets/content-kek',
  PIN_LOCAL_ENDPOINT: 'http://127.0.0.1:14000/v1',
  PIN_LOCAL_APPROVED: '1',
  PIN_LOCAL_MODEL: 'DeepSeek-v4.1-Flash-EXL3',
  PIN_LOCAL_PROVENANCE:
    'Owner-hosted DGX via existing SSH; spark/default alias resolves DeepSeek-v4.1-Flash-EXL3, EXL3 quantized; not on-device Mac inference',
});
// PDF and DOCX are parsed in a separate worker process, never in this one (invariant 10).
const { ExtractWorkerProcess } = await import('./local-extract.ts');
const extractWorker = await ExtractWorkerProcess.start();
const { createServer } = await import('../apps/server/src/index.ts');
const { app } = await createServer();
await app.listen({ host: '127.0.0.1', port: 3000 });
console.log('Pin private local preview: http://localhost:3000');
for (const signal of ['SIGTERM', 'SIGINT'])
  process.on(signal, () => {
    void app
      .close()
      .then(() => extractWorker.close())
      .then(() => process.exit(0));
  });
