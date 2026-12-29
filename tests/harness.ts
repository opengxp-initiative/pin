import { readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer as createNetServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { Store } from '../apps/server/src/store.ts';
import { Migrations, applyRuntimeGrants } from '../apps/server/src/migrations.ts';
import { createServer } from '../apps/server/src/index.ts';
import type { EventType } from '@pin/core/events';

/** A synthetic Trail event type, for tests that need some event and not a particular one. */
export const testEvent = (type: string) => type as EventType;

// Each test file gets its own disposable database, artifact directory and ports,
// so test files and parallel worktrees never share state.
type BeforeMigrations = (pool: Store['pool']) => Promise<void>;
export class TestService {
  static async start(options: Parameters<typeof createServer>[0] = {}, beforeMigrations?: BeforeMigrations) {
    // Test files run concurrently against one Postgres (default limit 100 connections): small pools keep the total in budget.
    process.env.PIN_DB_POOL_MAX ??= '3';
    const values = readEnv();
    const root =
      process.env.PIN_TEST_ROOT_DATABASE_URL ??
      `postgres://pin:${values.PIN_DB_PASSWORD}@127.0.0.1:${process.env.PIN_TEST_DB_PORT ?? 55432}/pin`;
    const name = 'pin_test_' + randomBytes(6).toString('hex');
    const artifactDir = await mkdtemp(join(tmpdir(), 'pin-artifacts-'));
    let prepared = false;
    let server: Awaited<ReturnType<typeof createServer>> | undefined;
    try {
      await prepareDatabase(root, name, values.PIN_APP_DB_PASSWORD, beforeMigrations);
      prepared = true;
      // Disposable services never reuse the private demo's bootstrap password.
      const password = randomBytes(24).toString('hex');
      // Each service gets a random content KEK in a temp file; it is removed with the artifact directory.
      const kekFile = join(artifactDir, 'content-kek');
      await writeFile(kekFile, randomBytes(32), { mode: 0o600 });
      Object.assign(process.env, {
        DATABASE_URL: withDatabase(root, name).replace(/\/\/pin:[^@]*@/, `//pin_app:${values.PIN_APP_DB_PASSWORD}@`),
        PIN_BOOTSTRAP_PASSWORD: password,
        PIN_ENABLE_TEST_PROVIDER: '1',
        PIN_FIXTURE_PORT: String(await freePort()),
        PIN_ARTIFACT_DIR: artifactDir,
        PIN_CONTENT_KEK_FILE: kekFile,
      });
      // Tests sign in constantly from one address and need quiet output; the rate-limit and logging tests set their own.
      process.env.PIN_LOG_LEVEL ??= 'silent';
      process.env.PIN_RATE_AUTH_PER_MINUTE ??= '100000';
      process.env.PIN_RATE_API_PER_MINUTE ??= '100000';
      process.env.PIN_RATE_IP_PER_MINUTE ??= '100000';
      server = await createServer(options);
      await server.app.listen({ host: '127.0.0.1', port: 0 });
      return new TestService(server, password, root, name, artifactDir);
    } catch (error) {
      await server?.app.close();
      if (prepared) await dropDatabase(root, name);
      await rm(artifactDir, { recursive: true, force: true });
      throw error;
    }
  }

  readonly app;
  readonly c;
  readonly runs;
  readonly commands;
  /** Recovery of work whose holder is gone: reservations, runs and commands. */
  readonly recover;
  readonly notifier;
  readonly outbox;
  readonly webhooks;
  private constructor(
    server: Awaited<ReturnType<typeof createServer>>,
    readonly password: string,
    private root: string,
    private database: string,
    private artifactDir: string,
  ) {
    this.app = server.app;
    this.c = server.c;
    this.runs = server.runs;
    this.commands = server.commands;
    this.recover = server.recover;
    this.notifier = server.notifier;
    this.outbox = server.outbox;
    this.webhooks = server.webhooks;
  }

  async request(method: string, path: string, token?: string, body?: unknown, headers: Record<string, string> = {}) {
    const response = await this.app.inject({
      method: method as any,
      url: '/api/v1' + path,
      headers: { ...headers, ...(token ? { authorization: 'Bearer ' + token } : {}) },
      payload: body as any,
    });
    return { status: response.statusCode, body: response.json() };
  }

  async login(username: string, password = this.password) {
    return (await this.request('POST', '/auth/login', undefined, { username, password })).body.token as string;
  }

  /** Adds the test route to policy so runs can complete without inference. */
  async enableTestModel(adminToken: string, password = this.password) {
    const policy = (await this.request('GET', '/policy', adminToken)).body;
    if (!policy.models.includes('test')) policy.models.push('test');
    return (
      await this.request('PUT', '/policy', adminToken, {
        ...policy,
        reason: 'Enable explicit test route for synthetic checks',
        password,
      })
    ).body;
  }

  /** Ends this instance's lease as if its process had died, then recovers as a restarted replica would. */
  async simulateCrash() {
    await this.c.store.pool.query(`UPDATE instances SET lease_until = now() - interval '1 second' WHERE id=$1`, [
      this.c.instance.id,
    ]);
    await this.recover();
    // An expired lease is final: the instance carries on under a new id.
    await this.c.instance.renew();
  }

  async close() {
    await this.app.close();
    await dropDatabase(this.root, this.database);
    await rm(this.artifactDir, { recursive: true, force: true });
  }
}
async function dropDatabase(root: string, name: string) {
  const admin = new Store(root, { poolMax: 3 });
  try {
    await withSlotRetry(() => admin.pool.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`));
  } finally {
    await admin.pool.end();
  }
}

async function prepareDatabase(root: string, name: string, appPassword: string, beforeMigrations?: BeforeMigrations) {
  const admin = new Store(root, { poolMax: 3 });
  try {
    await ensureRuntimeRole(admin, appPassword);
    await withSlotRetry(() => admin.pool.query(`CREATE DATABASE ${name}`));
  } finally {
    await admin.pool.end();
  }
  const schema = new Store(withDatabase(root, name), { poolMax: beforeMigrations ? 8 : 3 });
  try {
    await beforeMigrations?.(schema.pool);
    await withSlotRetry(() => new Migrations(schema.pool).apply());
    await applyRuntimeGrants(schema.pool, 'pin_app');
  } catch (error) {
    await dropDatabase(root, name);
    throw error;
  } finally {
    await schema.pool.end();
  }
}

// Other worktrees share this Postgres; when it is momentarily out of connection slots (53300) a start waits instead of failing.
async function withSlotRetry<T>(work: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await work();
    } catch (e: any) {
      if (e?.code !== '53300' || attempt >= 20) throw e;
      await new Promise(resolve => setTimeout(resolve, 250 * attempt));
    }
  }
}

/**
 * A fresh cluster (CI) has no runtime role yet; deploy/migrate.ts creates it in real deployments. Test files start
 * concurrently, so creation is serialised, and an existing role (a developer's database) is left untouched.
 */
export async function ensureRuntimeRole(admin: Pick<Store, 'pool'>, password: string) {
  const client = await admin.pool.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(710099)');
    const exists = await client.query(`SELECT 1 FROM pg_roles WHERE rolname = 'pin_app'`);
    if (!exists.rowCount) {
      const literal = (await client.query('SELECT quote_literal($1::text) AS q', [password])).rows[0].q;
      await client.query(`CREATE ROLE pin_app LOGIN PASSWORD ${literal} NOSUPERUSER NOCREATEDB NOCREATEROLE`);
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw error;
  } finally {
    client.release();
  }
}

// Secrets stay in the ignored env file; worktrees point PIN_TEST_ENV_FILE at the main checkout's copy.
function readEnv(): Record<string, string> {
  const file = process.env.PIN_TEST_ENV_FILE ?? 'secrets/deploy.env';
  return Object.fromEntries(
    readFileSync(file, 'utf8')
      .trim()
      .split('\n')
      .map(line => {
        const index = line.indexOf('=');
        return [line.slice(0, index), line.slice(index + 1)];
      }),
  );
}

function withDatabase(url: string, database: string) {
  const parsed = new URL(url);
  parsed.pathname = '/' + database;
  return parsed.toString();
}

function freePort() {
  return new Promise<number>((resolve, reject) => {
    const server = createNetServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      server.close(() => resolve(typeof address === 'object' && address ? address.port : 0));
    });
  });
}
