import pg from 'pg';
import { readdir, readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';

const LOCK_KEY = 710003;
const FILE_NAME = /^(\d{4})_([a-z0-9_]+)\.sql$/;
const ROLE_NAME = /^[a-z_][a-z0-9_]*$/;
export const defaultMigrationsDir = new URL('../../../deploy/migrations/', import.meta.url);

export type Migration = { version: number; name: string; sql: string; checksum: string };
type Queryable = pg.Pool | pg.PoolClient;

/** Forward-only numbered SQL migrations. Only maintenance jobs apply them; the runtime verifies. */
export class Migrations {
  constructor(
    private pool: pg.Pool,
    private dir: URL = defaultMigrationsDir,
  ) {}

  async files(): Promise<Migration[]> {
    const names = (await readdir(this.dir)).filter(n => n.endsWith('.sql')).sort();
    const files: Migration[] = [];
    for (const file of names) {
      const match = FILE_NAME.exec(file);
      if (!match) throw new Error(`Invalid migration file name: ${file}`);
      const sql = await readFile(new URL(file, this.dir), 'utf8');
      files.push({ version: Number(match[1]), name: `${match[1]}_${match[2]}`, sql, checksum: checksum(sql) });
    }
    files.forEach((f, i) => {
      if (f.version !== i + 1) throw new Error(`Migration numbering must be contiguous from 0001; found ${f.name}`);
    });
    return files;
  }

  /** Applies pending files in order under a dedicated advisory lock. */
  async apply(): Promise<string[]> {
    const files = await this.files();
    const client = await this.pool.connect();
    const applied: string[] = [];
    try {
      await client.query('SELECT pg_advisory_lock($1)', [LOCK_KEY]);
      await ensureLedger(client);
      const ledger = await readLedger(client);
      for (const file of files) {
        const recorded = ledger.get(file.version);
        if (recorded && recorded !== file.checksum) throw changed(file);
        // A legacy row has no checksum: files are idempotent, so run them and record the checksum.
        if (recorded) continue;
        await applyOne(client, file);
        applied.push(file.name);
      }
    } finally {
      await client.query('SELECT pg_advisory_unlock($1)', [LOCK_KEY]).catch(() => undefined);
      client.release();
    }
    return applied;
  }

  /** Runtime check: never changes the schema. Throws unless every known migration is applied unchanged. */
  async verify(): Promise<void> {
    const files = await this.files();
    const ledger = await readLedger(this.pool).catch((error: any) => {
      // Undefined table or column: no ledger yet, or the 1-column legacy form.
      if (error.code === '42P01' || error.code === '42703') throw outdated('schema_version is missing or legacy');
      throw error;
    });
    for (const file of files) {
      const recorded = ledger.get(file.version);
      if (!recorded) throw outdated(`migration ${file.name} is not applied`);
      if (recorded !== file.checksum) throw changed(file);
    }
  }
}

async function ensureLedger(client: Queryable) {
  await client.query(`CREATE TABLE IF NOT EXISTS schema_version (version integer PRIMARY KEY, applied_at timestamptz DEFAULT now());
    ALTER TABLE schema_version ADD COLUMN IF NOT EXISTS name text;
    ALTER TABLE schema_version ADD COLUMN IF NOT EXISTS checksum text`);
}

/** Maps version to checksum; rows without a checksum (the legacy form) are left out so they count as pending. */
async function readLedger(client: Queryable) {
  const rows = (await client.query('SELECT version, checksum FROM schema_version WHERE checksum IS NOT NULL')).rows;
  return new Map<number, string>(rows.map(r => [r.version, r.checksum]));
}

async function applyOne(client: pg.PoolClient, file: Migration) {
  const online = file.name === '0023_conversation_runs';
  try {
    // PostgreSQL forbids a concurrent build in a transaction. The session migration lock spans both phases.
    if (online)
      await client.query(file.sql.replace('CREATE INDEX IF NOT EXISTS', 'CREATE INDEX CONCURRENTLY IF NOT EXISTS'));
    await client.query('BEGIN');
    if (online) await verifyConversationIndex(client, file.sql);
    else await client.query(file.sql);
    await client.query(
      `INSERT INTO schema_version(version,name,checksum) VALUES($1,$2,$3)
       ON CONFLICT(version) DO UPDATE SET name=$2, checksum=$3, applied_at=now() WHERE schema_version.checksum IS NULL`,
      [file.version, file.name, file.checksum],
    );
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw new Error(`Migration ${file.name} failed: ${(error as Error).message}`);
  }
}

// IF NOT EXISTS accepts an unrelated object or the invalid index left by a cancelled build.
// Let this server normalize the same DDL on an empty table before recording the original checksum.
async function verifyConversationIndex(client: pg.PoolClient, sql: string) {
  await client.query('CREATE TEMP TABLE pin_index_check (LIKE records) ON COMMIT DROP');
  await client.query(
    sql.replace('records_conversation_runs', 'pin_expected_runs').replace('ON records', 'ON pin_index_check'),
  );
  const check = await client.query(`SELECT 1 FROM pg_index i
    WHERE i.indexrelid='records_conversation_runs'::regclass AND i.indrelid='records'::regclass
      AND i.indisvalid AND i.indisready AND NOT i.indisunique
      AND split_part(pg_get_indexdef(i.indexrelid),' USING ',2)
        = split_part(pg_get_indexdef('pg_temp.pin_expected_runs'::regclass),' USING ',2)`);
  if (!check.rowCount)
    throw new Error(
      'Invalid or conflicting records_conversation_runs index. Inspect it before retrying migration 0023.',
    );
}

const checksum = (sql: string) => createHash('sha256').update(sql).digest('hex');
const changed = (file: Migration) =>
  new Error(
    `Applied migration ${file.name} has changed since it was applied; refusing to continue. Add a new migration instead.`,
  );
const outdated = (why: string) =>
  new Error(
    `Database schema is outdated (${why}). Run the migrate job (deploy/migrate.ts) before starting the server.`,
  );

/** Least-privilege runtime grants. The role cannot write or rewrite the Trail except through pin_append_event. */
export async function applyRuntimeGrants(pool: pg.Pool, role: string) {
  if (!ROLE_NAME.test(role)) throw new Error('Invalid runtime role name');
  await pool.query(`DO $$ BEGIN EXECUTE format('GRANT CONNECT ON DATABASE %I TO ${role}', current_database()); END $$;
    GRANT USAGE ON SCHEMA public TO ${role};
    GRANT SELECT,INSERT,UPDATE ON records,reservations,content_keys TO ${role};
    GRANT SELECT ON events,schema_version TO ${role};
    GRANT SELECT,INSERT,UPDATE,DELETE ON rate_limits TO ${role};
    GRANT SELECT,INSERT,UPDATE,DELETE ON instances TO ${role};
    GRANT EXECUTE ON FUNCTION pin_append_event(text,text,text,text,text) TO ${role};
    GRANT EXECUTE ON FUNCTION pin_expire_app_tokens(text,text) TO ${role};
    GRANT EXECUTE ON FUNCTION pin_expire_records(text,timestamptz,integer) TO ${role};
    REVOKE UPDATE,DELETE,TRUNCATE,INSERT ON events FROM ${role};
    REVOKE INSERT,UPDATE,DELETE,TRUNCATE ON schema_version FROM ${role};
    REVOKE DELETE,TRUNCATE ON records,reservations,content_keys FROM ${role};
    GRANT SELECT,INSERT ON trail_anchors TO ${role};
    GRANT USAGE ON SEQUENCE trail_anchors_id_seq TO ${role};
    REVOKE UPDATE,DELETE,TRUNCATE ON trail_anchors FROM ${role}`);
}
