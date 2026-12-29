import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { operationRoutes, PinApiError, PinClient } from '../client.ts';

// @req FR-25
test('generated SDK matches the OpenAPI source', () => {
  const root = new URL('../../../', import.meta.url);
  execFileSync(process.execPath, ['--experimental-strip-types', 'scripts/generate-sdk.ts', '--check'], { cwd: root });
});

// @req FR-25
test('OpenAPI covers every registered public server route', async () => {
  const root = new URL('../../../', import.meta.url);
  const sourceDir = new URL('apps/server/src/', root);
  const files = await readdir(sourceDir);
  const serverRoutes = new Set<string>();
  for (const file of files.filter(file => file.endsWith('.ts'))) {
    const source = await readFile(new URL(file, sourceDir), 'utf8');
    for (const match of source.matchAll(/\b(?:app|c\.app)\.(get|post|put|delete|patch)\(\s*'([^']+)'/g)) {
      const route = match[2];
      if (route === '/health' || route === '/mcp' || route.startsWith('/api/v1/') || route.startsWith('/v1/')) {
        serverRoutes.add(`${match[1].toUpperCase()} ${route.replace(/:([A-Za-z0-9_]+)/g, '{$1}')}`);
      }
    }
  }

  const spec = JSON.parse(await readFile(new URL('docs/api/openapi.json', root), 'utf8'));
  const documentedRoutes = new Set<string>();
  const plannedRoutes = new Set<string>();
  for (const [path, pathItem] of Object.entries(spec.paths) as [string, Record<string, { 'x-planned'?: boolean }>][]) {
    for (const [method, operation] of Object.entries(pathItem)) {
      const key = `${method.toUpperCase()} ${path}`;
      documentedRoutes.add(key);
      if (operation['x-planned']) plannedRoutes.add(key);
    }
  }

  assert.deepEqual(
    [...serverRoutes].filter(route => !documentedRoutes.has(route)),
    [],
  );
  assert.deepEqual(
    [...documentedRoutes].filter(route => !serverRoutes.has(route) && !plannedRoutes.has(route)),
    [],
  );
});

// @req FR-25
test('run creation sends the caller token and serializes the declared request', async () => {
  let requestUrl = '';
  let request: RequestInit | undefined;
  const client = new PinClient('https://pin.example', 'scoped-token', async (input, init) => {
    requestUrl = String(input);
    request = init;
    return Response.json({ id: 'run-1', model: 'local' });
  });

  await client.createRun({ mode: 'chat', model: 'local', preset: 'general', input: 'synthetic input' });

  assert.equal(requestUrl, 'https://pin.example/api/v1/runs');
  assert.equal(request?.method, 'POST');
  assert.equal((request?.headers as Record<string, string>).Authorization, 'Bearer scoped-token');
  assert.deepEqual(JSON.parse(String(request?.body)), {
    mode: 'chat',
    model: 'local',
    preset: 'general',
    input: 'synthetic input',
  });
});

// @req FR-25
test('event cursors are encoded as query parameters and default to zero', async () => {
  let requestUrl = '';
  const client = new PinClient('https://pin.example/', undefined, async input => {
    requestUrl = String(input);
    return Response.json([]);
  });

  await client.events('run/with space');

  assert.equal(requestUrl, 'https://pin.example/api/v1/runs/run%2Fwith%20space/events?after=0');
});

// @req FR-25
test('generic request API and route metadata support schema-driven facades', async () => {
  let requestUrl = '';
  const client = new PinClient('https://pin.example', undefined, async input => {
    requestUrl = String(input);
    return Response.json({ run: { id: 'run-2' } });
  });

  const detail = await client.request('getRun', { path: { id: 'run-2' } });

  assert.equal(operationRoutes.getRun.method, 'GET');
  assert.equal(requestUrl, 'https://pin.example/api/v1/runs/run-2');
  assert.equal(detail.run.id, 'run-2');
});

// @req FR-25 M2-6
test('evidence verification wraps the bundle and structured API errors retain status and payload', async () => {
  let body = '';
  const success = new PinClient('https://pin.example', 'token', async (_input, init) => {
    body = String(init?.body);
    return Response.json({ valid: true });
  });
  await success.verify({ manifest: { version: 1 } });
  assert.deepEqual(JSON.parse(body), { bundle: { manifest: { version: 1 } } });

  const failing = new PinClient('https://pin.example', undefined, async () =>
    Response.json({ error: 'scope denied', code: 'SCOPE_DENIED', requestId: 'req-1' }, { status: 403 }),
  );
  await assert.rejects(
    failing.me(),
    error =>
      error instanceof PinApiError &&
      error.status === 403 &&
      error.message === 'scope denied' &&
      error.error?.code === 'SCOPE_DENIED' &&
      error.error.requestId === 'req-1',
  );
});
