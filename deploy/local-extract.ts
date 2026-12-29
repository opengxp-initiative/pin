import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';

/**
 * Starts the extraction worker (apps/extract) as a child process for the Mac preview, local development and tests:
 * a clean environment holding only the token digest (none of this process's database URL, KEK path or passwords),
 * loopback and its own port, and a per-start token. Sets PIN_EXTRACT_URL and PIN_EXTRACT_TOKEN_FILE for a server this
 * process starts afterwards; a server already running takes `settings` on its `config.extraction.worker`. Containers
 * give stronger isolation; this keeps parsers out of the server process only.
 */
export class ExtractWorkerProcess {
  static async start(env: Record<string, string> = {}) {
    const dir = await mkdtemp(join(tmpdir(), 'pin-extract-'));
    const token = randomBytes(32).toString('hex');
    const tokenFile = join(dir, 'extract-token');
    await writeFile(tokenFile, token, { mode: 0o600 });
    const child = spawn(process.execPath, ['--import', 'tsx', 'apps/extract/src/main.ts'], {
      env: {
        PATH: process.env.PATH ?? '',
        PIN_EXTRACT_TOKEN_SHA256: createHash('sha256').update(token).digest('hex'),
        PIN_EXTRACT_PORT: '0',
        ...env,
      },
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    const port = await listening(child);
    const url = `http://127.0.0.1:${port}`;
    Object.assign(process.env, { PIN_EXTRACT_URL: url, PIN_EXTRACT_TOKEN_FILE: tokenFile });
    return new ExtractWorkerProcess(child, url, token, tokenFile, dir);
  }

  private constructor(
    readonly child: ChildProcess,
    readonly url: string,
    readonly token: string,
    readonly tokenFile: string,
    private dir: string,
  ) {}

  /** Where a running server finds this worker (`config.extraction.worker`). */
  get settings() {
    return { url: this.url, tokenFile: this.tokenFile };
  }

  async close() {
    delete process.env.PIN_EXTRACT_URL;
    delete process.env.PIN_EXTRACT_TOKEN_FILE;
    if (this.child.exitCode === null) {
      const exited = new Promise(resolve => this.child.once('exit', resolve));
      this.child.kill('SIGTERM');
      await exited;
    }
    await rm(this.dir, { recursive: true, force: true });
  }
}

function listening(child: ChildProcess) {
  return new Promise<number>((resolve, reject) => {
    child.once('exit', code => reject(new Error(`extraction worker exited (${code}) before listening`)));
    createInterface({ input: child.stdout! }).on('line', line => {
      try {
        const message = JSON.parse(line);
        if (message.msg === 'pin-extract listening') resolve(message.port);
      } catch {
        /* not a status line */
      }
    });
  });
}
