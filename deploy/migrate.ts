import { createHash, createHmac, pbkdf2Sync, randomBytes } from 'node:crypto';
import pg from 'pg';
import { Migrations, applyRuntimeGrants } from '../apps/server/src/migrations.ts';
import { requireValue, Store } from '../apps/server/src/store.ts';
import { loadKeyRing } from '@pin/content-crypto/keys';
import { ContentCrypto } from '@pin/content-crypto';
import { encryptLegacyContent } from '../apps/server/src/content-migration.ts';
const url = process.env.PIN_MIGRATION_DATABASE_URL ?? process.env.DATABASE_URL;
const pool = new pg.Pool({ connectionString: url, max: 2 });
// A migration can finish with a finding (0022 skips its index when duplicates exist): show it in the deploy output.
pool.on('connect', client =>
  client.on('notice', notice => notice.severity === 'WARNING' && console.warn(`Postgres warning: ${notice.message}`)),
);
try {
  const applied = await new Migrations(pool).apply();
  console.log(applied.length ? `Applied migrations: ${applied.join(', ')}` : 'No pending migrations');
  const password = process.env.PIN_APP_DB_PASSWORD;
  requireValue(password && /^[a-f0-9]{48}$/.test(password), 'Runtime database password required');
  await pool.query(
    `DO $$ BEGIN IF NOT EXISTS(SELECT FROM pg_roles WHERE rolname='pin_app') THEN CREATE ROLE pin_app LOGIN; END IF; END $$`,
  );
  // Only the SCRAM verifier is sent: the statement text reaches the server log (deploy/pgaudit.sql logs owner statements).
  await pool.query(
    `ALTER ROLE pin_app PASSWORD '${scramVerifier(password!)}' NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION`,
  );
  await applyRuntimeGrants(pool, 'pin_app');
  console.log('Pin schema and least-privilege runtime grants applied');
  // Ordinary chat content written before encryption existed is sealed once, through the normal write path.
  const store = Object.assign(new Store(url!), { pool });
  store.content = new ContentCrypto(pool, await loadKeyRing());
  const sealed = await encryptLegacyContent(store);
  console.log('Legacy plaintext chat content encrypted:', JSON.stringify(sealed));
} finally {
  await pool.end();
}

/** What Postgres stores for a SCRAM-SHA-256 password (RFC 5803): salt, StoredKey and ServerKey, never the password. */
function scramVerifier(secret: string) {
  const salt = randomBytes(16);
  const salted = pbkdf2Sync(secret, salt, 4096, 32, 'sha256');
  const key = (label: string) => createHmac('sha256', salted).update(label).digest();
  const stored = createHash('sha256').update(key('Client Key')).digest('base64');
  return `SCRAM-SHA-256$4096:${salt.toString('base64')}$${stored}:${key('Server Key').toString('base64')}`;
}
