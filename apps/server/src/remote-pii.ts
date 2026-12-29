import { readFile } from 'node:fs/promises';
import { request } from 'node:https';
import { BlockList, isIPv4 } from 'node:net';
import { z } from 'zod';
import { modelKinds } from '@pin/privacy';
import type { Scope } from './store.ts';

// Use a literal address with an IP certificate SAN, never a second DNS lookup or a proxy.
const allowed = new BlockList();
allowed.addSubnet('10.0.0.0', 8);
allowed.addSubnet('172.16.0.0', 12);
allowed.addSubnet('192.168.0.0', 16);
allowed.addAddress('127.0.0.1');

const name = z.string().min(1).max(128);
const service = z.strictObject({
  id: z.string().regex(/^[a-z][a-z0-9-]{0,47}$/),
  label: name,
  tenant: name,
  workspace: name,
  address: z.string().refine(ip => isIPv4(ip) && allowed.check(ip)),
  port: z.number().int().min(1).max(65535),
  caFile: z.string().startsWith('/'),
  certFile: z.string().startsWith('/'),
  keyFile: z.string().startsWith('/'),
});
type Service = z.infer<typeof service>;

export function loadPiiServices(value?: string): Service[] {
  if (!value?.trim()) return [];
  try {
    const services = z.array(service).max(128).parse(JSON.parse(value));
    if (new Set(services.map(s => s.id)).size !== services.length) throw new Error();
    return services;
  } catch {
    throw new Error('Invalid PIN_PII_SERVICES. Check IDs, workspace, private IPv4 address and TLS file paths.');
  }
}

export function approvedServices(services: Service[], scope: Scope) {
  return services.filter(s => s.tenant === scope.tenant && s.workspace === scope.workspace);
}

const response = z.strictObject({
  spans: z
    .array(
      z.strictObject({
        start: z.number().int(),
        end: z.number().int(),
        kind: z.enum(modelKinds),
        score: z.number().min(0).max(1),
      }),
    )
    .max(10000),
});

export async function remoteSpans(services: Service[], scope: Scope, id: string | undefined, text: string) {
  const target = approvedServices(services, scope).find(s => s.id === id);
  if (!target) throw new Error('Detector not provisioned');
  const raw = await analyze(target, text);
  return response.parse(JSON.parse(raw)).spans;
}

// A single request with a wall-clock deadline. No automatic redirects, retries or shared TLS sessions.
async function analyze(target: Service, text: string) {
  const signal = AbortSignal.timeout(20000);
  const [ca, cert, key] = await Promise.all(
    [target.caFile, target.certFile, target.keyFile].map(file => readFile(file, { signal })),
  );
  const body = JSON.stringify({ text });
  return new Promise<string>((resolve, reject) => {
    const req = request({
      host: target.address,
      port: target.port,
      path: '/v1/analyze',
      method: 'POST',
      agent: false,
      ca,
      cert,
      key,
      minVersion: 'TLSv1.2',
      rejectUnauthorized: true,
      signal,
      headers: {
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(body),
        'cache-control': 'no-store',
      },
    });
    req.on('error', reject);
    req.on('response', res => {
      res.on('error', reject);
      if (res.statusCode !== 200 || res.headers['content-type']?.split(';')[0] !== 'application/json') {
        res.destroy();
        return reject(new Error('Detector refused check'));
      }
      const chunks: Buffer[] = [];
      let size = 0;
      res.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > 1024 * 1024) return res.destroy(new Error('Oversized detector response'));
        chunks.push(chunk);
      });
      res.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    });
    req.end(body);
  });
}
