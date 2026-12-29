// Seeds (and with --reset, rebuilds) a synthetic demo workspace through the server's own routes.
// Usage: node --import tsx scripts/demo-seed.ts [--target local|tunnel|env] [--reset --yes-reset-demo <database>]
// Credentials come from the target's env file or environment, never from arguments; none is printed.
import { existsSync } from 'node:fs';
import { createServer as createNetServer } from 'node:net';
import { Demo } from './demo/api.ts';
import { demoUsers, seedDemo } from './demo/seed.ts';
import { announceReset, resetTarget } from './demo/reset.ts';
import { describeTarget, kekProblem, parseArgs, resetRefusal, resolveTarget, type Target } from './demo/target.ts';

try {
  await main();
} catch (error) {
  console.error((error as Error).message);
  process.exit(1);
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const target = resolveTarget(args);
  console.log(describeTarget(target));
  const missing = kekProblem(target);
  if (missing) throw new Error(missing);
  if (args.reset) {
    const refusal = resetRefusal(args, target);
    if (refusal) throw new Error(refusal);
    await announceReset(target);
    await resetTarget(target);
    console.log('Database recreated and migrated.');
  }
  await seedTarget(target);
}

async function seedTarget(target: Target) {
  Object.assign(process.env, {
    DATABASE_URL: target.appUrl,
    PIN_BOOTSTRAP_PASSWORD: target.bootstrapPassword,
    PIN_ARTIFACT_DIR: target.artifactDir,
    PIN_CONTENT_KEK_FILE: target.kekFile,
    // The seed only ever runs the free synthetic route and must not start background workers.
    PIN_ENABLE_TEST_PROVIDER: '1',
    PIN_SCHEDULER: 'off',
    PIN_NOTIFIER: 'off',
    PIN_FIXTURE_PORT: String(await freePort()),
  });
  if (!process.env.PIN_DEEPSEEK_KEY_FILE && existsSync('secrets/deepseek'))
    process.env.PIN_DEEPSEEK_KEY_FILE = 'secrets/deepseek';
  const { createServer } = await import('../apps/server/src/index.ts');
  const server = await createServer();
  try {
    const call = async (method: string, path: string, token?: string, body?: unknown) => {
      const response = await server.app.inject({
        method: method as 'GET',
        url: '/api/v1' + path,
        headers: token ? { authorization: 'Bearer ' + token } : {},
        payload: body as object,
      });
      return { status: response.statusCode, body: response.json() };
    };
    const demo = new Demo(
      call,
      target.bootstrapPassword,
      { store: server.c.store, auth: server.c.auth, notifier: server.notifier },
      line => console.log('  ' + line),
    );
    const result = await seedDemo(demo, target.bootstrapPassword);
    console.log(`Demo workspace seeded. Model routes allowed: ${result.routes.join(', ')}.`);
    console.log(`Sign in as: ${demoUsers.join(', ')} (password: PIN_BOOTSTRAP_PASSWORD from the target's env file).`);
    console.log('Only the free test route ran; no paid request was made.');
  } finally {
    await server.app.close();
  }
}

function freePort() {
  return new Promise<number>((resolve, reject) => {
    const probe = createNetServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => {
      const address = probe.address();
      probe.close(() => resolve(typeof address === 'object' && address ? address.port : 0));
    });
  });
}
