import { runtimeEngineName } from '@pin/runtime-pi';
import { loadPiiServices } from './remote-pii.ts';
import type { ValidationMode } from './record-validation.ts';

const list = (value: string | undefined) =>
  (value ?? '')
    .split(',')
    .map(item => item.trim())
    .filter(Boolean);
const positiveInt = (value: string | undefined, fallback: number) => {
  const number = Number(value);
  return Number.isInteger(number) && number > 0 ? number : fallback;
};
const number = (value: string | undefined, fallback: number) => (value === undefined ? fallback : Number(value));
const envName = (ref: string) => ref.toUpperCase().replaceAll('-', '_');

/**
 * The server's configuration, parsed once from the environment when the server starts. This is the only place that
 * reads `PIN_*` variables; everything else receives the parsed value (through `Context.config`, or as a parameter).
 * Tests start a server with the environment they need and change a setting on `c.config`, never on `process.env`.
 *
 * The content keys, Trail anchors, the time-stamp authority, telemetry and the Registry seed have their own loaders
 * with validation and fail-closed rules; they read the same environment (`env`), a copy taken at startup.
 *
 * Most settings are read where they are used, so changing one on a running server takes effect. Read once at startup
 * and fixed afterwards: the database URL and pool size, host and port, CORS, proxy trust, HSTS, the log level, worker
 * on/off and intervals, the fixture service, record validation (then `Store.validation`) and the run engine.
 */
export function loadConfig(source: NodeJS.ProcessEnv = process.env) {
  const env = { ...source };
  return {
    env,
    inkSigningKeyFile: env.PIN_INK_SIGNING_KEY_FILE,
    databaseUrl: env.DATABASE_URL ?? 'postgres://pin:pin@127.0.0.1:55432/pin',
    /** Connections per pool; the test harness sets it low so parallel test files fit the database's limit. */
    dbPoolMax: Number(env.PIN_DB_POOL_MAX) || undefined,
    host: env.PIN_HOST ?? '127.0.0.1',
    port: Number(env.PORT ?? 3000),
    publicUrl: env.PIN_PUBLIC_URL,
    /** Browser origins allowed to call the API; unset means the local web and desktop clients. */
    corsOrigins: env.PIN_CORS_ORIGINS ? list(env.PIN_CORS_ORIGINS) : undefined,
    /** A hop count or a list of proxy addresses (rate-limits.ts `proxyTrust`). */
    trustProxy: env.PIN_TRUST_PROXY,
    hsts: env.PIN_HSTS === '1',
    logLevel: env.PIN_LOG_LEVEL ?? 'info',
    defaultWorkspace: env.PIN_DEFAULT_WORKSPACE ?? 'demo',
    bootstrapPassword: env.PIN_BOOTSTRAP_PASSWORD,
    devAutoMigrate: env.PIN_DEV_AUTO_MIGRATE === '1',
    artifactDir: env.PIN_ARTIFACT_DIR ?? 'var/artifacts',
    recordValidation: validationMode(env),
    /** The run engine (`pi` by default); part of the qualified configuration, so a switch needs requalification. */
    runtimeEngine: runtimeEngineName(env.PIN_RUNTIME_ENGINE),
    build: { commit: env.PIN_BUILD_COMMIT ?? null, imageDigest: env.PIN_IMAGE_DIGEST ?? null },
    fixture: {
      port: Number(env.PIN_FIXTURE_PORT ?? 3001),
      browserExecutablePath: env.PIN_BROWSER_EXECUTABLE,
      browserWsEndpoint: env.PIN_BROWSER_WS_ENDPOINT,
    },
    /** The synthetic `test` model route; off in production. */
    testProvider: env.PIN_ENABLE_TEST_PROVIDER === '1',
    workers: {
      notifier: env.PIN_NOTIFIER !== 'off',
      scheduler: env.PIN_SCHEDULER !== 'off',
      instanceTickMs: number(env.PIN_INSTANCE_TICK_MS, 2000),
      instanceLeaseMs: number(env.PIN_INSTANCE_LEASE_MS, 30000),
      retentionIntervalMs: number(env.PIN_RETENTION_INTERVAL_MS, 5 * 60000),
      privateChatSweepMs: number(env.PIN_PRIVATE_CHAT_SWEEP_MS, 60000),
    },
    rateLimits: {
      auth: positiveInt(env.PIN_RATE_AUTH_PER_MINUTE, 30),
      scim: positiveInt(env.PIN_RATE_SCIM_PER_MINUTE, 60),
      api: positiveInt(env.PIN_RATE_API_PER_MINUTE, 600),
      ip: positiveInt(env.PIN_RATE_IP_PER_MINUTE, 1500),
    },
    /** Active folder grants one device may hold (SR-28). */
    maxGrantsPerDevice: positiveInt(env.PIN_MAX_GRANTS_PER_DEVICE, 50),
    oidc: {
      entraAuthority: env.PIN_OIDC_ENTRA_AUTHORITY ?? 'https://login.microsoftonline.com',
      googleIssuer: env.PIN_OIDC_GOOGLE_ISSUER ?? 'https://accounts.google.com',
      allowInsecure: env.PIN_OIDC_ALLOW_INSECURE === '1',
    },
    /** Invariant 12: the only SMTP hosts mail may be sent to. */
    smtpAllowedHosts: list(env.PIN_SMTP_ALLOWED_HOSTS),
    piiWorkspaces: list(env.PIN_PII_GLINER_WORKSPACES),
    piiDirectory: env.PIN_PII_GLINER_DIRECTORY?.trim(),
    piiServices: loadPiiServices(env.PIN_PII_SERVICES),
    credentials: {
      /** The file holding a named secret: PIN_CREDENTIAL_FILE_<NAME>, or PIN_DEEPSEEK_KEY_FILE for `deepseek`. */
      file: (ref: string): string | undefined =>
        env[ref === 'deepseek' ? 'PIN_DEEPSEEK_KEY_FILE' : `PIN_CREDENTIAL_FILE_${envName(ref)}`],
      /** Hosts a named secret may be sent to (PIN_CREDENTIAL_HOSTS_<NAME>); undefined uses the built-in default. */
      hosts: (ref: string): string[] | undefined => {
        const configured = env[`PIN_CREDENTIAL_HOSTS_${envName(ref)}`];
        return configured ? list(configured).map(host => host.toLowerCase()) : undefined;
      },
    },
    extraction: {
      /** The secret-less worker that parses PDF and DOCX (apps/extract); without it binary documents are refused. */
      worker: {
        url: env.PIN_EXTRACT_URL?.trim() || undefined,
        tokenFile: env.PIN_EXTRACT_TOKEN_FILE,
        timeoutMs: number(env.PIN_EXTRACT_TIMEOUT_MS, 90_000),
        maxResponseBytes: number(env.PIN_EXTRACT_MAX_RESPONSE_BYTES, 4 * 1024 * 1024),
      },
      /** The OCR and layout sidecar. */
      url: env.PIN_EXTRACTION_URL?.trim() || undefined,
      pandocUrl: env.PIN_PANDOC_URL?.trim() || undefined,
      timeoutMs: number(env.PIN_EXTRACTION_TIMEOUT_MS, 120000),
      maxResponseBytes: number(env.PIN_EXTRACTION_MAX_RESPONSE_BYTES, 20 * 1024 * 1024),
      maxPages: env.PIN_EXTRACTION_MAX_PAGES ?? '200',
      structure: env.PIN_EXTRACTION_STRUCTURE === '1',
      ocrLanguages: (env.PIN_OCR_LANGS ?? 'en').split(',').map(language => language.trim()),
      ocrMinConfidence: number(env.PIN_OCR_MIN_CONFIDENCE, 0.8),
      ocrForce: env.PIN_OCR_FORCE === '1',
      ocrEngine: env.PIN_OCR_ENGINE ?? 'auto',
      ocrMinPageChars: number(env.PIN_OCR_MIN_PAGE_CHARS, 20),
    },
  };
}

export type Config = ReturnType<typeof loadConfig>;
export type ExtractionConfig = Config['extraction'];
export type CredentialConfig = Config['credentials'];

declare module 'fastify' {
  interface FastifyInstance {
    /** The server's configuration, for request code that has no Context (`req.server.config`). */
    config: Config;
  }
}

/**
 * PIN_RECORD_VALIDATION=strict|warn. Unset: strict under the test runner, warn everywhere else, so a release can
 * surface real-data mismatches in the Trail-adjacent log before writes start failing. The deployment sets `warn`
 * explicitly; flip it to `strict` one release after the warn log has stayed empty (docs/data-dictionary/README.md).
 */
export function validationMode(env: NodeJS.ProcessEnv): ValidationMode {
  const configured = env.PIN_RECORD_VALIDATION;
  if (configured === 'strict' || configured === 'warn') return configured;
  return env.NODE_TEST_CONTEXT || env.NODE_ENV === 'test' ? 'strict' : 'warn';
}
