import { readdir, readFile, unlink, writeFile } from 'node:fs/promises';
import { connect } from 'node:net';

export interface IsolationFacts {
  uid: number | null;
  /** From /proc/mounts; null where that cannot be read (not Linux). */
  rootReadOnly: boolean | null;
  rootWritable: boolean;
  secretFiles: string[];
  secretEnv: string[];
  egress: { target: string; connected: boolean };
}

// Where orchestrators mount secrets and service-account tokens.
const secretDirs = ['/run/secrets', '/var/run/secrets'];
const secretName = /PASSWORD|SECRET|TOKEN|CREDENTIAL|KEK|_KEY|^KEY|DATABASE_URL|_FILE$/i;
// The only credential-shaped setting the worker has: a digest, not a secret.
const allowedEnv = new Set(['PIN_EXTRACT_TOKEN_SHA256']);

/**
 * What the worker can observe about its own isolation. Used by `--self-check` (CI probe of the real container)
 * and by the IQ through GET /v1/facts. A compromised worker could lie, so this corroborates the static
 * definitions in deploy/ rather than replacing them.
 */
export async function isolationFacts(egressProbe: string): Promise<IsolationFacts> {
  return {
    uid: process.getuid?.() ?? null,
    rootReadOnly: await rootReadOnly(),
    rootWritable: await rootWritable(),
    secretFiles: (await Promise.all(secretDirs.map(listed))).flat(),
    secretEnv: Object.keys(process.env).filter(name => secretName.test(name) && !allowedEnv.has(name)),
    egress: { target: egressProbe, connected: await reachable(egressProbe) },
  };
}

/**
 * The one isolation rule, for the worker's `--self-check` and for the IQ, which applies it to the report the worker
 * sends (so the report is read as untrusted data: anything missing or of the wrong type fails). Fail closed: a uid
 * that cannot be read cannot show the worker is not root.
 */
export function isolationProblems(report: unknown): string[] {
  if (!report || typeof report !== 'object') return ['no isolation report'];
  const i = report as Partial<Record<keyof IsolationFacts, any>>;
  return [
    (typeof i.uid !== 'number' || i.uid === 0) && 'runs as root or reports no uid',
    i.rootReadOnly !== true && 'root filesystem not read-only',
    i.rootWritable !== false && 'root filesystem writable',
    !(Array.isArray(i.secretFiles) && i.secretFiles.length === 0) && 'secret files mounted',
    !(Array.isArray(i.secretEnv) && i.secretEnv.length === 0) && 'credential-like environment variables',
    i.egress?.connected !== false && `outbound connection to ${i.egress?.target ?? 'the probe'} possible`,
  ].filter((p): p is string => Boolean(p));
}

async function rootReadOnly() {
  const mounts = await readFile('/proc/mounts', 'utf8').catch(() => undefined);
  const root = mounts
    ?.split('\n')
    .filter(line => line.split(' ')[1] === '/')
    .at(-1);
  return root ? root.split(' ')[3].split(',').includes('ro') : null;
}

async function rootWritable() {
  const probe = '/.pin-extract-write-probe';
  try {
    await writeFile(probe, '');
    await unlink(probe).catch(() => undefined);
    return true;
  } catch {
    return false;
  }
}

async function listed(dir: string) {
  const entries = await readdir(dir, { recursive: true }).catch(() => [] as string[]);
  return entries.map(entry => `${dir}/${entry}`);
}

function reachable(target: string, timeoutMs = 2000) {
  const at = target.lastIndexOf(':');
  const host = target.slice(0, at).replace(/^\[|\]$/g, '');
  const port = Number(target.slice(at + 1));
  return new Promise<boolean>(resolve => {
    const socket = connect({ host, port, timeout: timeoutMs });
    const done = (connected: boolean) => {
      socket.destroy();
      resolve(connected);
    };
    socket.once('connect', () => done(true));
    socket.once('timeout', () => done(false));
    socket.once('error', () => done(false));
  });
}
