import { createServer } from 'node:https';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { isIPv4 } from 'node:net';

// Use a dedicated client CA for the Pin server(s) allowed to use this detector.
export async function detectorServer(directory, detect) {
  const [ca, cert, key] = await Promise.all(
    ['client-ca.pem', 'server.pem', 'server.key'].map(file => readFile(join(directory, file))),
  );
  const options = {
    ca,
    cert,
    key,
    requestCert: true,
    rejectUnauthorized: true,
    minVersion: 'TLSv1.2',
    requestTimeout: 15000,
    headersTimeout: 5000,
    connectionsCheckingInterval: 1000,
  };
  let busy = false;
  const server = createServer(options, async (req, res) => {
    res.setHeader('cache-control', 'no-store');
    res.setHeader('connection', 'close');
    if (req.method !== 'POST' || req.url !== '/v1/analyze') return res.writeHead(404).end();
    if (req.headers['content-type'] !== 'application/json') return res.writeHead(415).end();
    if (busy) return res.writeHead(503).end();
    let text;
    try {
      const chunks = [];
      let size = 0;
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 80000) return res.writeHead(413).end();
        chunks.push(chunk);
      }
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      text = body.text;
      if (typeof text !== 'string' || Object.keys(body).length !== 1) return res.writeHead(400).end();
      if (text.length > 12000) return res.writeHead(413).end();
    } catch {
      return res.writeHead(400).end();
    }
    if (busy) return res.writeHead(503).end();
    busy = true;
    try {
      const signal = AbortSignal.timeout(18000);
      const spans = await detect(text, signal);
      signal.throwIfAborted();
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ spans }));
    } catch {
      res.writeHead(503).end();
    } finally {
      busy = false;
    }
  });
  server.maxConnections = 32;
  return server;
}

if (import.meta.main) {
  const [modelDir, tlsDir, address = '127.0.0.1', port = '9443'] = process.argv.slice(2);
  if (
    !modelDir ||
    !tlsDir ||
    !isIPv4(address) ||
    !/^(?:127\.0\.0\.1$|10\.|192\.168\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(address) ||
    !Number.isInteger(Number(port)) ||
    Number(port) < 1 ||
    Number(port) > 65535
  )
    throw new Error('Usage: node serve.mjs MODEL_DIR TLS_DIR [PRIVATE_IPV4] [PORT]');
  const { loadDetector } = await import('./gliner.mjs');
  const server = await detectorServer(tlsDir, await loadDetector(modelDir));
  server.listen(Number(port), address);
}
