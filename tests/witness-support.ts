import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

/**
 * A real anchor witness (crates/pin-witness) for tests: its own key and data directory in a temp dir, on a free
 * loopback port. The binary comes from PIN_TEST_WITNESS_BIN (CI builds it with --locked), or is built once here
 * with cargo.
 */
export class TestWitness {
  private constructor(
    readonly url: string,
    readonly dir: string,
    private child: ChildProcess,
  ) {}

  static async start() {
    const bin = witnessBinary();
    const dir = await mkdtemp(join(tmpdir(), 'pin-witness-'));
    execFileSync(bin, ['keygen', '--out', join(dir, 'witness-key')], { stdio: 'ignore' });
    const port = await freePort();
    const child = spawn(bin, ['serve'], {
      env: {
        PIN_WITNESS_KEY_FILE: join(dir, 'witness-key'),
        PIN_WITNESS_DATA_DIR: join(dir, 'data'),
        PIN_WITNESS_LISTEN: `127.0.0.1:${port}`,
      },
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    child.stderr!.resume();
    const url = `http://127.0.0.1:${port}`;
    await waitFor(url, child);
    return new TestWitness(url, dir, child);
  }

  get keyFile() {
    return join(this.dir, 'witness-key');
  }

  /** The witness's own head log (one file per key). */
  async log() {
    const key = (await (await fetch(this.url + '/v1/key')).json()).keyId as string;
    return {
      path: join(this.dir, 'data', `heads-${key}.jsonl`),
      text: await readFile(join(this.dir, 'data', `heads-${key}.jsonl`), 'utf8'),
    };
  }

  async stop() {
    this.child.kill('SIGTERM');
    await new Promise(r => (this.child.exitCode === null ? this.child.once('exit', r) : r(undefined)));
    await rm(this.dir, { recursive: true, force: true });
  }
}

let built: string | undefined;

function witnessBinary() {
  if (process.env.PIN_TEST_WITNESS_BIN) return resolve(process.env.PIN_TEST_WITNESS_BIN);
  const bin = resolve('crates/target/debug/pin-witness');
  if (!built) {
    execFileSync('cargo', ['build', '--quiet', '--manifest-path', 'crates/Cargo.toml', '-p', 'pin-witness'], {
      stdio: 'inherit',
    });
    built = bin;
  }
  if (!existsSync(bin)) throw new Error('pin-witness was not built');
  return bin;
}

async function waitFor(url: string, child: ChildProcess) {
  for (let i = 0; i < 100; i++) {
    if (child.exitCode !== null) throw new Error(`pin-witness exited with ${child.exitCode}`);
    const ok = await fetch(url + '/health').then(
      r => r.ok,
      () => false,
    );
    if (ok) return;
    await new Promise(r => setTimeout(r, 50));
  }
  throw new Error('pin-witness did not start');
}

function freePort() {
  return new Promise<number>((done, fail) => {
    const server = createServer();
    server.once('error', fail);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      server.close(() => done(typeof address === 'object' && address ? address.port : 0));
    });
  });
}
