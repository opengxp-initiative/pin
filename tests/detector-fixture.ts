import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, copyFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import type { TestContext } from 'node:test';
import type { ModelSpan } from '@pin/privacy';
import { demoScope } from '../apps/server/src/store.ts';

type Detect = (text: string, signal: AbortSignal) => ModelSpan[] | Promise<ModelSpan[]>;

export async function detectorFixture(t: TestContext, detect: Detect) {
  const dir = await mkdtemp(join(tmpdir(), 'pin-privacy-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const role of ['server', 'client']) {
    execFileSync(
      'openssl',
      [
        'req',
        '-x509',
        '-newkey',
        'ec',
        '-pkeyopt',
        'ec_paramgen_curve:prime256v1',
        '-nodes',
        '-days',
        '1',
        '-subj',
        '/CN=' + role,
        '-addext',
        'subjectAltName=IP:127.0.0.1',
        '-keyout',
        role + '.key',
        '-out',
        role + '.pem',
      ],
      { cwd: dir, stdio: 'ignore' },
    );
  }
  await copyFile(join(dir, 'client.pem'), join(dir, 'client-ca.pem'));
  const { detectorServer } = await import(resolve('apps/pii/serve.mjs'));
  const seen: string[] = [];
  const server: import('node:https').Server = await detectorServer(dir, (text: string, signal: AbortSignal) => {
    seen.push(text);
    return detect(text, signal);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  const target = {
    ...demoScope,
    id: 'lab',
    label: 'Test lab',
    address: '127.0.0.1',
    port: (server.address() as AddressInfo).port,
    certFile: join(dir, 'client.pem'),
    keyFile: join(dir, 'client.key'),
    caFile: join(dir, 'server.pem'),
  };
  return { target, seen, server };
}
