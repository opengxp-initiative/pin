// The hardened call to internal services (extraction worker, Docling, pandoc, egress gateway health): their answers
// are untrusted, so redirects, oversized and slow answers and broken JSON end in this server's own 502/504.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { InternalService } from '../apps/server/src/internal-service.ts';

let server: Server;
let base: string;
let followed = 0;

before(async () => {
  server = createServer((req, res) => {
    if (req.url === '/ok') return void res.writeHead(200, { 'content-type': 'application/json' }).end('{"a":1}');
    if (req.url === '/redirect') return void res.writeHead(302, { location: '/followed' }).end();
    if (req.url === '/followed') return void (followed++, res.end('{}'));
    if (req.url === '/declared') return void res.writeHead(200, { 'content-length': '5000' }).end('x'.repeat(5000));
    if (req.url === '/streamed') {
      // No content-length: only counting the bytes read catches it.
      res.writeHead(200);
      for (let i = 0; i < 10; i++) res.write('x'.repeat(500));
      return void res.end();
    }
    if (req.url === '/slow') return void setTimeout(() => res.end('{}'), 500);
    if (req.url === '/stalls') {
      res.writeHead(200);
      res.write('{"partial":');
      return void setTimeout(() => res.end('1}'), 500);
    }
    if (req.url === '/broken') return void res.writeHead(200, { 'content-type': 'application/json' }).end('{not json');
    res.writeHead(422, { 'content-type': 'application/json' }).end('{"error":"unreadable"}');
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => server.close());

const service = (timeoutMs = 2000) => new InternalService('Test sidecar', base, { timeoutMs, maxBytes: 1000 });

// @req INV-10
test('an answer is read whole within the cap; a refusal is the caller to interpret', async () => {
  const ok = await service().call('/ok');
  assert.deepEqual([ok.ok, ok.status, ok.type, ok.json()], [true, 200, 'application/json', { a: 1 }]);
  const refused = await service().call('/refused');
  assert.deepEqual([refused.ok, refused.status, refused.json()], [false, 422, { error: 'unreadable' }]);
});

// @req INV-10
test('redirects, oversized, slow and broken answers end in the server’s own 502 or 504', async () => {
  await assert.rejects(service().call('/redirect'), { statusCode: 502, message: 'Test sidecar unavailable' });
  assert.equal(followed, 0, 'the redirect is never followed');
  await assert.rejects(service().call('/declared'), { statusCode: 502, message: 'Test sidecar answer too large' });
  await assert.rejects(service().call('/streamed'), { statusCode: 502, message: 'Test sidecar answer too large' });
  await assert.rejects(service(100).call('/slow'), { statusCode: 504, message: 'Test sidecar timed out' });
  // The timeout covers the body too, not only the headers.
  await assert.rejects(service(100).call('/stalls'), { statusCode: 504, message: 'Test sidecar timed out' });
  const broken = await service().call('/broken');
  assert.throws(() => broken.json(), { statusCode: 502, message: 'Test sidecar returned invalid JSON' });
  const unreachable = new InternalService('Test sidecar', 'http://127.0.0.1:1', { timeoutMs: 1000, maxBytes: 10 });
  await assert.rejects(unreachable.call('/ok'), { statusCode: 502, message: 'Test sidecar unavailable' });
});
