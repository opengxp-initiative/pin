import { createPrivateKey, createPublicKey, sign, type KeyObject } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { canonicalJson } from '@pin/core';
import { connectWitness } from './anchor-witness.ts';
import { keyIdOf, type AnchorStatement, type ChainLink, type SignedAnchor } from './trail-chain.ts';
import { timestamp, tsaConfig, type TsaConfig } from './tsa.ts';

export type AnchorRequest = {
  workspace: string;
  tenant: string;
  trigger: AnchorStatement['trigger'];
  head: { seq: number; hash: string };
};
/** Reads the stored chain after `seq`, up to the proposed head. */
export type SegmentReader = (afterSeq: number) => Promise<ChainLink[]>;

/**
 * Whoever holds the anchor key. In production that is the anchor witness (`crates/pin-witness`), a separate process
 * that signs a head only when the chain extends the last head it signed. The app holds no private key then.
 */
export interface AnchorSigner {
  readonly mode: 'witness' | 'local';
  readonly keyId: string;
  readonly publicKey: KeyObject;
  readonly publicPem: string;
  /** The TSA the signer stamps with, if any. */
  readonly tsaUrl: string | null;
  /** Where the signer runs: the witness URL, or null for the in-process signer. */
  readonly location: string | null;
  anchor(request: AnchorRequest, segment: SegmentReader): Promise<SignedAnchor>;
}

/**
 * TESTS AND DEVELOPMENT ONLY. Signs in the app process with a key file the app can read, which is exactly the
 * exposure the witness removes (docs/architecture/trail-anchoring.md). It needs PIN_ANCHOR_LOCAL_SIGNER=1, is refused
 * under NODE_ENV=production, and fails IQ-WITNESS.
 */
export class LocalAnchorSigner implements AnchorSigner {
  readonly mode = 'local' as const;
  readonly location = null;
  readonly publicKey: KeyObject;
  readonly keyId: string;
  readonly publicPem: string;
  readonly tsaUrl: string | null;

  constructor(
    private privateKey: KeyObject,
    readonly tsa?: TsaConfig,
  ) {
    if (privateKey.asymmetricKeyType !== 'ed25519') throw configError('PIN_ANCHOR_KEY_FILE must hold an Ed25519 key');
    this.publicKey = createPublicKey(privateKey);
    this.keyId = keyIdOf(this.publicKey);
    this.publicPem = this.publicKey.export({ type: 'spki', format: 'pem' }).toString();
    this.tsaUrl = tsa?.url.href ?? null;
  }

  async anchor(request: AnchorRequest): Promise<SignedAnchor> {
    // RFC 8785 canonical JSON (FR-34), byte-identical to what the witness signs for the same fields.
    const statement = canonicalJson({
      v: 1,
      type: 'pin.trail-anchor',
      workspace: request.workspace,
      tenant: request.tenant,
      seq: request.head.seq,
      hash: request.head.hash,
      anchoredAt: new Date().toISOString(),
      trigger: request.trigger,
      keyId: this.keyId,
    } satisfies AnchorStatement);
    const anchor: SignedAnchor = {
      statement,
      signature: sign(null, Buffer.from(statement), this.privateKey).toString('base64'),
      tsa: null,
    };
    // No network call while an evidence export holds the chain lock.
    if (this.tsa && request.trigger !== 'evidence-export') anchor.tsa = await timestamp(this.tsa, statement);
    return anchor;
  }
}

export type AnchorConfig = { signer: AnchorSigner; dir: string; intervalMs: number };

const HOUR = 3_600_000;

/**
 * Undefined when anchoring is not configured. PIN_ANCHOR_WITNESS_URL selects the witness (production);
 * PIN_ANCHOR_KEY_FILE with PIN_ANCHOR_LOCAL_SIGNER=1 the in-process signer (tests and development). Writes the public
 * key beside the export so it can be copied off-host. Startup fails on any misconfiguration.
 */
export async function loadAnchorConfig(env: NodeJS.ProcessEnv): Promise<AnchorConfig | undefined> {
  const signer = await loadSigner(env);
  if (!signer) return undefined;
  const dir = env.PIN_ANCHOR_DIR;
  if (!dir) throw configError('PIN_ANCHOR_DIR is required for Trail anchoring (a directory outside the database)');
  const intervalMs = Number(env.PIN_ANCHOR_INTERVAL_MS ?? HOUR);
  if (!Number.isSafeInteger(intervalMs) || intervalMs < 0)
    throw configError('PIN_ANCHOR_INTERVAL_MS must be a whole number of milliseconds (0 turns the schedule off)');
  await mkdir(dir, { recursive: true, mode: 0o700 });
  await writeFile(join(dir, `anchor-key-${signer.keyId}.pub`), signer.publicPem, { flag: 'w', mode: 0o644 });
  return { signer, dir, intervalMs };
}

async function loadSigner(env: NodeJS.ProcessEnv): Promise<AnchorSigner | undefined> {
  const tsa = tsaConfig(env);
  if (env.PIN_ANCHOR_WITNESS_URL) {
    if (env.PIN_ANCHOR_KEY_FILE)
      throw configError('PIN_ANCHOR_KEY_FILE must not be set with PIN_ANCHOR_WITNESS_URL: the app holds no anchor key');
    if (tsa) throw configError('With the anchor witness, configure the TSA on the witness (PIN_WITNESS_TSA_URL)');
    if (!env.PIN_ANCHOR_DIR) throw configError('PIN_ANCHOR_DIR is required with PIN_ANCHOR_WITNESS_URL');
    return connectWitness(env.PIN_ANCHOR_WITNESS_URL);
  }
  if (!env.PIN_ANCHOR_KEY_FILE) {
    if (tsa) throw configError('PIN_TSA_URL needs PIN_ANCHOR_KEY_FILE: timestamps cover signed anchors');
    return undefined;
  }
  if (env.PIN_ANCHOR_LOCAL_SIGNER !== '1')
    throw configError(
      'PIN_ANCHOR_KEY_FILE signs in the app process, for tests and development only: set PIN_ANCHOR_WITNESS_URL, or PIN_ANCHOR_LOCAL_SIGNER=1 outside production',
    );
  if (env.NODE_ENV === 'production') throw configError('The local anchor signer is refused when NODE_ENV=production');
  if (!env.PIN_ANCHOR_DIR)
    throw configError('PIN_ANCHOR_DIR is required with PIN_ANCHOR_KEY_FILE (a directory outside the database)');
  const pem = await readFile(env.PIN_ANCHOR_KEY_FILE, 'utf8').catch(() => {
    throw configError('PIN_ANCHOR_KEY_FILE cannot be read');
  });
  return new LocalAnchorSigner(parseKey(pem), tsa);
}

function parseKey(pem: string) {
  try {
    return createPrivateKey(pem);
  } catch {
    // Never echo the file: it is a private key.
    throw configError('PIN_ANCHOR_KEY_FILE is not a PEM private key');
  }
}

export const configError = (message: string) => Object.assign(new Error(message), { statusCode: 500 });
