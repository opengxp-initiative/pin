import { readFile, stat } from 'node:fs/promises';

export type Reply = { status: number; body: any; headers: Headers; text: string };

/** Minimal client for the public API. Tokens stay in memory; nothing here logs a request body. */
export class PinClient {
  constructor(readonly origin: string) {}

  async call(method: string, path: string, token?: string, body?: unknown): Promise<Reply> {
    const response = await fetch(this.origin + path, {
      method,
      redirect: 'error',
      signal: AbortSignal.timeout(60_000),
      headers: {
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = response.headers.get('content-type')?.includes('application/pdf') ? '' : await response.text();
    let parsed: any = text;
    try {
      parsed = JSON.parse(text);
    } catch {}
    return { status: response.status, body: parsed, headers: response.headers, text };
  }

  api = (method: string, path: string, token?: string, body?: unknown) =>
    this.call(method, '/api/v1' + path, token, body);

  async bytes(path: string, token: string) {
    const response = await fetch(this.origin + '/api/v1' + path, {
      headers: { authorization: `Bearer ${token}` },
      redirect: 'error',
      signal: AbortSignal.timeout(60_000),
    });
    if (!response.ok) throw new Error(`GET ${path} returned ${response.status}`);
    return Buffer.from(await response.arrayBuffer());
  }

  async login(username: string, password: string) {
    const reply = await this.api('POST', '/auth/login', undefined, { username, password });
    if (reply.status !== 200 || !reply.body?.token) throw new Error(`Sign-in as ${username} failed (${reply.status})`);
    return reply.body.token as string;
  }
}

/** A password from a file (first line) or typed at a terminal without echo. Never from the command line. */
export async function readPassword(file?: string) {
  if (file) {
    const info = await stat(file);
    if (process.platform !== 'win32' && info.mode & 0o077)
      process.stderr.write(`Warning: ${file} is readable by other users; restrict it to mode 0600.\n`);
    const value = (await readFile(file, 'utf8')).split('\n')[0].trim();
    if (!value) throw new Error('The password file is empty');
    return value;
  }
  return promptHidden('Administrator password: ');
}

function promptHidden(question: string) {
  return new Promise<string>((resolve, reject) => {
    const stdin = process.stdin;
    if (!stdin.isTTY) return reject(new Error('No terminal for the password prompt; use --password-file'));
    process.stderr.write(question);
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    let value = '';
    const finish = (error?: Error) => {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.off('data', onData);
      process.stderr.write('\n');
      if (error) reject(error);
      else resolve(value);
    };
    const onData = (chunk: string) => {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n') return finish();
        if (ch === '\u0003') return finish(new Error('Cancelled'));
        value = ch === '\u007f' || ch === '\b' ? value.slice(0, -1) : value + ch;
      }
    };
    stdin.on('data', onData);
  });
}
