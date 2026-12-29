import { existsSync, readFileSync, statSync } from 'node:fs';

/** Where the demo data goes. Holds secrets (URLs with passwords); never print a Target, use `describeTarget`. */
export interface Target {
  kind: 'local' | 'tunnel' | 'env';
  host: string;
  port: number;
  database: string;
  rootUrl: string;
  appUrl: string;
  bootstrapPassword: string;
  kekFile: string;
  artifactDir: string;
}

export interface Args {
  target: Target['kind'];
  reset: boolean;
  confirmReset?: string;
  database?: string;
}

const presets = {
  local: {
    envFile: 'secrets/local.env',
    port: 55433,
    kek: 'secrets/local-content-kek',
    artifacts: 'var/local-artifacts',
  },
  tunnel: {
    envFile: 'secrets/deploy.env',
    port: 55432,
    kek: 'secrets/content-kek',
    artifacts: 'var/demo-tunnel-artifacts',
  },
};
export const loopbackHosts = ['127.0.0.1', 'localhost', '::1', '[::1]'];

export function parseArgs(argv: string[]): Args {
  const args: Args = { target: 'local', reset: false };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    const value = () => argv[++i] ?? fail(`${flag} needs a value`);
    if (flag === '--reset') args.reset = true;
    else if (flag === '--yes-reset-demo') args.confirmReset = value();
    else if (flag === '--database') args.database = value();
    else if (flag === '--target') {
      const target = value();
      if (!['local', 'tunnel', 'env'].includes(target)) fail('--target must be local, tunnel or env');
      args.target = target as Target['kind'];
    } else fail(`Unknown argument ${flag}`);
  }
  return args;
}

/** Credentials come from the target's env file or environment, never from argv. */
export function resolveTarget(args: Args, env: NodeJS.ProcessEnv = process.env): Target {
  const database = args.database ?? 'pin';
  if (!/^[a-z][a-z0-9_]{0,62}$/.test(database)) fail('Database names are lowercase letters, digits and underscores');
  if (args.target === 'env') return fromEnvironment(env, database);
  const preset = presets[args.target];
  if (!existsSync(preset.envFile)) fail(`Missing ${preset.envFile}`);
  const values = readEnvFile(preset.envFile);
  for (const name of ['PIN_DB_PASSWORD', 'PIN_APP_DB_PASSWORD', 'PIN_BOOTSTRAP_PASSWORD'])
    if (!values[name]) fail(`${preset.envFile} lacks ${name}`);
  const url = (user: string, password: string) => `postgres://${user}:${password}@127.0.0.1:${preset.port}/${database}`;
  return {
    kind: args.target,
    host: '127.0.0.1',
    port: preset.port,
    database,
    rootUrl: url('pin', values.PIN_DB_PASSWORD),
    appUrl: url('pin_app', values.PIN_APP_DB_PASSWORD),
    bootstrapPassword: values.PIN_BOOTSTRAP_PASSWORD,
    kekFile: preset.kek,
    artifactDir: preset.artifacts,
  };
}

/** For a container on the server: the migration URL, app password and secrets are already in its environment. */
function fromEnvironment(env: NodeJS.ProcessEnv, database: string): Target {
  for (const name of ['DATABASE_URL', 'PIN_APP_DB_PASSWORD', 'PIN_BOOTSTRAP_PASSWORD', 'PIN_ARTIFACT_DIR'])
    if (!env[name]) fail(`--target env needs ${name} in the environment`);
  const root = new URL(env.DATABASE_URL!);
  root.pathname = `/${database}`;
  const app = new URL(root);
  app.username = 'pin_app';
  app.password = env.PIN_APP_DB_PASSWORD!;
  return {
    kind: 'env',
    host: root.hostname,
    port: Number(root.port || 5432),
    database,
    rootUrl: root.href,
    appUrl: app.href,
    bootstrapPassword: env.PIN_BOOTSTRAP_PASSWORD!,
    kekFile: env.PIN_CONTENT_KEK_FILE ?? fail('--target env needs PIN_CONTENT_KEK_FILE'),
    artifactDir: env.PIN_ARTIFACT_DIR!,
  };
}

/** Why a reset must not run, or undefined when every safeguard is satisfied. */
export function resetRefusal(args: Args, target: Target, env: NodeJS.ProcessEnv = process.env): string | undefined {
  if (args.confirmReset !== target.database)
    return `Refusing to reset: pass --yes-reset-demo ${target.database} to confirm the database name exactly.`;
  const localMac = target.kind === 'local' && loopbackHosts.includes(target.host);
  if (!localMac && env.PIN_DEMO_RESET_ALLOWED !== '1')
    return 'Refusing to reset a database that is not the local Mac demo database: set PIN_DEMO_RESET_ALLOWED=1 to allow it.';
  return undefined;
}

/** Both reset and seed need the content KEK: without it the seeded chat content could never be read back. */
export function kekProblem(target: Target): string | undefined {
  if (!existsSync(target.kekFile)) return `The content KEK file ${target.kekFile} is missing; refusing to continue.`;
  return statSync(target.kekFile).size === 32 ? undefined : `The content KEK file ${target.kekFile} is not 32 bytes.`;
}

/** What is shown to the operator. Contains no credentials. */
export const describeTarget = (t: Target) =>
  `${t.kind} target: PostgreSQL ${t.host}:${t.port}, database "${t.database}", artifacts ${t.artifactDir}, KEK ${t.kekFile}`;

function readEnvFile(file: string): Record<string, string> {
  return Object.fromEntries(
    readFileSync(file, 'utf8')
      .split('\n')
      .filter(line => line.includes('='))
      .map(line => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]),
  );
}

export function fail(message: string): never {
  throw new Error(message);
}
