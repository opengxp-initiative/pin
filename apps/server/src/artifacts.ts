import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { digest, requireValue } from './store.ts';
export class Artifacts {
  constructor(private root: string) {}
  async save(bytes: Buffer) {
    const hash = digest(bytes);
    await mkdir(this.root, { recursive: true, mode: 0o700 });
    try {
      await writeFile(join(this.root, hash), bytes, { flag: 'wx', mode: 0o600 });
    } catch (e: any) {
      if (e.code !== 'EEXIST') throw e;
    }
    return hash;
  }
  async read(hash: string) {
    requireValue(/^[a-f0-9]{64}$/.test(hash), 'Invalid artifact digest');
    return readFile(join(this.root, hash));
  }
}
