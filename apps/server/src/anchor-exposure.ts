import { createPrivateKey, createPublicKey } from 'node:crypto';
import { readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { AnchorSigner } from './anchor-config.ts';
import { keyIdOf } from './trail-chain.ts';

const MAX_KEY_FILE = 16 * 1024;
const DEFAULT_PROBE_DIRS = ['/run/secrets'];

/**
 * Whether this process can read the private half of the anchor key (IQ-WITNESS). With the in-process signer it
 * always can. With the witness, every small file under the secret mounts (PIN_ANCHOR_KEY_PROBE_DIRS, default
 * /run/secrets, plus PIN_ANCHOR_DIR and any PIN_ANCHOR_KEY_FILE) is tried as a private key and compared with the
 * witness key id. Contents are parsed in memory and never returned; only the matching path names are.
 */
export async function anchorKeyExposure(signer: AnchorSigner, env: NodeJS.ProcessEnv) {
  if (signer.mode === 'local') return { exposed: true, where: ['in-process signer (PIN_ANCHOR_KEY_FILE)'] };
  const roots = [
    ...(env.PIN_ANCHOR_KEY_PROBE_DIRS ? env.PIN_ANCHOR_KEY_PROBE_DIRS.split(',') : DEFAULT_PROBE_DIRS),
    env.PIN_ANCHOR_DIR,
    env.PIN_ANCHOR_KEY_FILE,
  ].filter((p): p is string => Boolean(p?.trim()));
  const where: string[] = [];
  for (const root of roots)
    for (const file of await candidates(root.trim(), 3)) if ((await keyIdIn(file)) === signer.keyId) where.push(file);
  return { exposed: where.length > 0, where: [...new Set(where)], probed: roots };
}

/** Regular files under `path` (or `path` itself), following the symlinks Kubernetes secret volumes use. */
async function candidates(path: string, depth: number): Promise<string[]> {
  const info = await stat(path).catch(() => undefined);
  if (!info) return [];
  if (info.isFile()) return info.size <= MAX_KEY_FILE ? [path] : [];
  if (!info.isDirectory() || depth === 0) return [];
  const names = await readdir(path).catch(() => [] as string[]);
  const nested = await Promise.all(names.map(name => candidates(join(path, name), depth - 1)));
  return nested.flat();
}

async function keyIdIn(file: string) {
  const text = await readFile(file, 'utf8').catch(() => '');
  if (!text.includes('PRIVATE KEY')) return undefined;
  try {
    const key = createPrivateKey(text);
    return key.asymmetricKeyType === 'ed25519' ? keyIdOf(createPublicKey(key)) : undefined;
  } catch {
    return undefined;
  }
}
