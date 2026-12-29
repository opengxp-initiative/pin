/** Limits for one parse. They travel into the parse thread, so they are plain data. */
export interface Limits {
  /** Largest accepted request body (the server's upload limit is the same 10 MB). */
  maxBytes: number;
  /** A PDF with more pages is refused, never silently truncated. */
  maxPages: number;
  /** Wall-clock limit for one parse; the thread is terminated when it runs out. */
  parseTimeoutMs: number;
  /** Retained sources are capped at 200,000 characters by the server; larger text is refused here already. */
  maxTextChars: number;
  /** DOCX: sum of the uncompressed sizes declared in the zip directory, and the number of entries. */
  maxInflatedBytes: number;
  maxZipEntries: number;
  /** V8 heap of the parse thread; a document that needs more is refused instead of exhausting the worker. */
  heapMb: number;
  /** Largest JSON answer the worker sends (the server applies its own cap as well). */
  maxResponseBytes: number;
}

export interface Config {
  host: string;
  port: number;
  /** SHA-256 (hex) of the shared bearer token. The worker holds only this digest, never the token. */
  tokenSha256: string;
  /** host:port the isolation self-check tries to reach; it must fail inside the deployed container. */
  egressProbe: string;
  concurrency: number;
  queue: number;
  limits: Limits;
}

const number = (env: NodeJS.ProcessEnv, name: string, fallback: number, min = 1) => {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min) throw new Error(`${name} must be an integer of at least ${min}`);
  return value;
};

export function limitsFromEnv(env: NodeJS.ProcessEnv): Limits {
  return {
    maxBytes: number(env, 'PIN_EXTRACT_MAX_BYTES', 10 * 1024 * 1024),
    maxPages: number(env, 'PIN_EXTRACT_MAX_PAGES', 200),
    parseTimeoutMs: number(env, 'PIN_EXTRACT_PARSE_TIMEOUT_MS', 60_000),
    maxTextChars: number(env, 'PIN_EXTRACT_MAX_TEXT_CHARS', 200_000),
    maxInflatedBytes: number(env, 'PIN_EXTRACT_MAX_INFLATED_BYTES', 64 * 1024 * 1024),
    maxZipEntries: number(env, 'PIN_EXTRACT_MAX_ZIP_ENTRIES', 2000),
    heapMb: number(env, 'PIN_EXTRACT_HEAP_MB', 256),
    maxResponseBytes: number(env, 'PIN_EXTRACT_MAX_RESPONSE_BYTES', 4 * 1024 * 1024),
  };
}

/** Refuses to start without the token digest: the worker never serves unauthenticated parse requests. */
export function configFromEnv(env: NodeJS.ProcessEnv): Config {
  const tokenSha256 = (env.PIN_EXTRACT_TOKEN_SHA256 ?? '').trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(tokenSha256))
    throw new Error('PIN_EXTRACT_TOKEN_SHA256 must be the SHA-256 (64 hex characters) of the shared token');
  return {
    host: env.PIN_EXTRACT_HOST ?? '127.0.0.1',
    port: number(env, 'PIN_EXTRACT_PORT', 3200, 0), // 0: any free port (tests)
    tokenSha256,
    egressProbe: egressProbe(env),
    concurrency: number(env, 'PIN_EXTRACT_CONCURRENCY', 2),
    queue: number(env, 'PIN_EXTRACT_QUEUE', 8),
    limits: limitsFromEnv(env),
  };
}

export const egressProbe = (env: NodeJS.ProcessEnv) => env.PIN_EXTRACT_EGRESS_PROBE ?? '1.1.1.1:443';
