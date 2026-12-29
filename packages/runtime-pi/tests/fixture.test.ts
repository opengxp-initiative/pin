import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { createServer } from 'node:http';
import { existsSync } from 'node:fs';
import test from 'node:test';
import { chromium } from 'playwright-core';
import { FixtureConnector } from '../index.ts';

function browserUnavailable(): string | false {
  if (process.env.PIN_TEST_BROWSER_WS_ENDPOINT) return false; // a running deploy/Dockerfile.browser container
  const configured = process.env.PIN_TEST_BROWSER_EXECUTABLE;
  if (configured) return existsSync(configured) ? false : `PIN_TEST_BROWSER_EXECUTABLE does not exist: ${configured}`;
  return existsSync(chromium.executablePath())
    ? false
    : 'Playwright Chromium is not installed; set PIN_TEST_BROWSER_EXECUTABLE or run `npx playwright install chromium`';
}

// @req M4-1 INV-06
test('fixture connector performs real fixed HTTP lookup/write and blocks blind retry', async context => {
  const content = 'Reviewed synthetic change';
  const digest = createHash('sha256').update(content).digest('hex');
  let writes = 0;
  let forbiddenRequests = 0;
  const server = createServer(async (request, response) => {
    if (request.url === '/browser') {
      response.setHeader('content-type', 'text/html');
      response.end(
        '<html><body><h1>Synthetic fixture browser</h1><p>Read only fixture record.</p><script>fetch("/forbidden")</script><img src="/forbidden"><iframe src="/forbidden"></iframe></body></html>',
      );
      return;
    }
    if (request.url === '/forbidden') {
      forbiddenRequests++;
      response.end('Unexpected request');
      return;
    }
    if (request.url === '/records/redirect') {
      response.writeHead(302, { location: 'https://example.com' });
      response.end();
      return;
    }
    if (request.url === '/receipts/command-1') {
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify({ commandId: 'command-1', status: 'succeeded', digest }));
      return;
    }
    if (request.url === '/receipts/missing') {
      response.statusCode = 404;
      response.end('{}');
      return;
    }
    if (request.url === '/receipts/broken') {
      response.statusCode = 500;
      response.end('{}');
      return;
    }
    if (request.method === 'POST') {
      writes++;
      for await (const _chunk of request) {
        /* Drain the bounded test request. */
      }
      if (request.url === '/records/uncertain') {
        response.destroy();
        return;
      }
      response.setHeader('content-type', 'application/json');
      response.end(
        JSON.stringify({
          commandId: 'command-1',
          status: 'succeeded',
          digest,
          record: { id: 'fixture-1', name: 'Synthetic', status: 'draft', revision: 2, digest, content },
        }),
      );
      return;
    }
    response.end(JSON.stringify({ id: 'fixture-1', name: 'Synthetic', status: 'draft', revision: 1, digest }));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const connector = new FixtureConnector({
      baseUrl: `http://127.0.0.1:${address.port}`,
      browserExecutablePath: process.env.PIN_TEST_BROWSER_EXECUTABLE,
      browserWsEndpoint: process.env.PIN_TEST_BROWSER_WS_ENDPOINT,
    });
    assert.equal((await connector.lookup('fixture-1')).id, 'fixture-1');
    await assert.rejects(connector.lookup('../outside'), /forbidden/);
    await assert.rejects(connector.lookup('redirect'), /redirects/);
    const receipt = await connector.write({
      recordId: 'fixture-1',
      commandId: 'command-1',
      content,
      expectedDigest: digest,
    });
    assert.equal(receipt.status, 'succeeded');
    await assert.rejects(
      connector.write({ recordId: 'fixture-1', commandId: 'command-1', content, expectedDigest: digest }),
      /already attempted/,
    );
    assert.equal(writes, 1);
    assert.equal((await connector.receipt('command-1'))?.status, 'succeeded');
    assert.equal(await connector.receipt('missing'), null);
    await assert.rejects(connector.receipt('broken'), /inconclusive/);
    await connector.write({
      recordId: 'fixture-1',
      commandId: 'command-1',
      content,
      expectedDigest: digest,
      retryAfterReconciliation: true,
    });
    assert.equal(writes, 2);
    writes = 1;
    const uncertain = await connector.write({
      recordId: 'uncertain',
      commandId: 'command-2',
      content,
      expectedDigest: digest,
    });
    assert.equal(uncertain.status, 'uncertain');
    assert.equal(writes, 2);
    const skip = browserUnavailable();
    if (skip) context.skip(`browser read skipped after HTTP assertions passed: ${skip}`);
    else {
      const browser = await connector.browserRead();
      assert.match(browser.text, /Synthetic fixture browser/);
      assert.equal(forbiddenRequests, 0);
    }
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

// @req INV-12 M1-4
test('browser tool is unavailable without a browser endpoint and rejects non-websocket endpoints', async () => {
  const connector = new FixtureConnector({ baseUrl: 'http://127.0.0.1:9' });
  await assert.rejects(connector.browserRead(), /PIN_BROWSER_WS_ENDPOINT/);
  assert.throws(
    () => new FixtureConnector({ baseUrl: 'http://127.0.0.1:9', browserWsEndpoint: 'http://browser:3100' }),
    /ws: or wss:/,
  );
});
