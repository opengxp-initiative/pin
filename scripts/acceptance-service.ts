// Disposable real-service acceptance for the native executor.
// Starts a throwaway Pin service/database (synthetic data, `test` model only),
// runs the ignored Rust acceptance tests against it, then drops everything.
// Credentials travel only in the child's environment; nothing secret is printed.
import { spawn } from 'node:child_process';
import { ExtractWorkerProcess } from '../deploy/local-extract.ts';
import { TestService } from '../tests/harness.ts';

const cargoArgs = [
  'test',
  '--locked',
  '--manifest-path',
  'apps/desktop/src-tauri/Cargo.toml',
  'real_service',
  '--',
  '--ignored',
  '--test-threads=1',
  ...process.argv.slice(2),
];

const worker = await ExtractWorkerProcess.start();
const service = await TestService.start().catch(async error => {
  await worker.close();
  throw error;
});
let child: ReturnType<typeof spawn> | undefined;
let closing = false;
async function shutdown(code: number) {
  if (closing) return;
  closing = true;
  child?.kill('SIGTERM');
  try {
    await service.close();
  } finally {
    await worker.close();
  }
  console.log('Disposable service stopped and database dropped.');
  process.exit(code);
}
for (const signal of ['SIGINT', 'SIGTERM'] as const) process.on(signal, () => void shutdown(130));

try {
  const address = service.app.server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  const base = `http://127.0.0.1:${port}/api/v1`;
  console.log(`Disposable Pin service: ${base}`);
  // The native client only needs the synthetic user and reviewer credentials.
  const { DATABASE_URL, PIN_BOOTSTRAP_PASSWORD, PIN_CONTENT_KEK_FILE, PIN_EXTRACT_TOKEN_FILE, ...inherited } =
    process.env;
  const env = {
    ...inherited,
    PIN_ACCEPT_BASE: base,
    PIN_ACCEPT_USER_TOKEN: await service.login('employee'),
    PIN_ACCEPT_REVIEWER_TOKEN: await service.login('reviewer'),
    PIN_ACCEPT_REVIEWER_PASSWORD: service.password,
  };
  await service.enableTestModel(await service.login('admin'));
  child = spawn('cargo', cargoArgs, { stdio: 'inherit', env });
  const code = await new Promise<number>(resolve => child!.on('exit', c => resolve(c ?? 1)));
  await shutdown(code);
} catch (error) {
  console.error('Acceptance launcher failed:', error instanceof Error ? error.message : 'unknown error');
  await shutdown(1);
}
