import { legacyCandidates, needsSealing } from '@pin/content-crypto/sealing';
import type { Store } from './store.ts';

/**
 * One-time job: encrypts ordinary chat content that was stored as plaintext before content encryption existed.
 * It re-writes each record through Store.put, the same code path as new writes, so every key and field follows one rule.
 * Trail events already written are append-only and keep their plaintext; only resetting the demo epoch removes them.
 * Safe to repeat: records with nothing left to seal are skipped.
 */
export async function encryptLegacyContent(store: Store) {
  const counts: Record<string, number> = {};
  const client = await store.pool.connect();
  try {
    for await (const row of legacyCandidates(client)) {
      // The service may have edited, sealed or expired this row while we walked the page.
      const sealed = await store.transactionOn(client, async tx => {
        const current = (
          await tx.query('SELECT data FROM records WHERE workspace=$1 AND id=$2 AND kind=$3 AND tenant=$4 FOR UPDATE', [
            row.workspace,
            row.id,
            row.kind,
            row.tenant,
          ])
        ).rows[0];
        if (!current || !needsSealing(row.kind, current.data)) return false;
        if (current.data.id !== row.id) throw new Error('Legacy content id does not match the stored record');
        await store.put(row.kind, current.data, { workspace: row.workspace, tenant: row.tenant }, tx);
        return true;
      });
      if (sealed) counts[row.kind] = (counts[row.kind] ?? 0) + 1;
    }
    return counts;
  } finally {
    client.release();
  }
}
