// Maintenance job: rewraps every live content key onto the active KEK, or checks that an old KEK can be retired.
// Usage: node --import tsx scripts/rotate-kek.ts [--status | --verify-retired <kek-id>] [--batch <n>]
// KEKs come from the same environment as the server (PIN_CONTENT_KEK_FILE, PIN_CONTENT_KEK_PREVIOUS_FILES, or
// PIN_CONTENT_KEY_PROVIDER=transit). Only KEK ids (fingerprints) and counts are printed, never key material.
// See docs/architecture/content-encryption.md and the runbook's "Content key escrow and rotation".
import { loadConfig } from '../apps/server/src/config.ts';
import { Migrations } from '../apps/server/src/migrations.ts';
import { Store } from '../apps/server/src/store.ts';
import { loadKeyRing } from '@pin/content-crypto/keys';
import { KekRotation } from '@pin/content-crypto/rotation';

type Args = { status: boolean; retire?: string; batch?: number };

try {
  process.exitCode = await main(parseArgs(process.argv.slice(2)));
} catch (error) {
  console.error((error as Error).message);
  process.exitCode = 1;
}

async function main(args: Args) {
  const ring = await loadKeyRing();
  const url = process.env.PIN_MIGRATION_DATABASE_URL || process.env.DATABASE_URL;
  if (!url) throw new Error('Set PIN_MIGRATION_DATABASE_URL or DATABASE_URL');
  const store = new Store(url, { poolMax: loadConfig().dbPoolMax });
  try {
    await new Migrations(store.pool).verify();
    const rotation = new KekRotation(store, ring, args.batch);
    console.log(`Active KEK ${ring.activeId}; held: ${ring.ids.join(', ')}`);
    if (args.retire) return report(await rotation.verifyRetirement(args.retire));
    if (!args.status) {
      const result = await rotation.rotate();
      console.log(`Rotation ${result.rotationId} to ${result.toKekId}:`, JSON.stringify(result.workspaces));
    }
    const references = await rotation.references();
    console.log('Live content keys per KEK:', JSON.stringify(references));
    return Object.keys(references).some(id => id !== ring.activeId) ? 2 : 0;
  } finally {
    await store.pool.end();
  }
}

function report(retirement: { kekId: string; liveReferences: number; retirable: boolean }) {
  if (retirement.retirable) {
    console.log(`KEK ${retirement.kekId}: no live content key references it. It may be removed from this deployment.`);
    return 0;
  }
  console.error(
    `KEK ${retirement.kekId} still wraps ${retirement.liveReferences} live content keys. Do not retire it.`,
  );
  return 2;
}

function parseArgs(argv: string[]): Args {
  const args: Args = { status: false };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--status') args.status = true;
    else if (argv[i] === '--verify-retired') args.retire = argv[++i] || usage();
    else if (argv[i] === '--batch') args.batch = positive(argv[++i]);
    else usage();
  }
  return args;
}

function positive(value: string | undefined) {
  const n = Number(value);
  return Number.isSafeInteger(n) && n > 0 ? n : usage();
}

function usage(): never {
  throw new Error('Usage: rotate-kek.ts [--status | --verify-retired <kek-id>] [--batch <n>]');
}
