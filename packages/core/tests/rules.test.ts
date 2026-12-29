import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isActiveRun, isIdempotentWrite } from '../index.ts';

// @req INV-06
test('a client resends with its key exactly the writes the server de-duplicates, never one that returns a secret', () => {
  for (const [method, path] of [
    ['POST', '/api/v1/runs'],
    ['POST', '/api/v1/runs/r1/proposals'],
    ['POST', '/api/v1/proposals/p1/execute'],
    ['POST', '/api/v1/commands/c1/reconcile'],
    ['PUT', '/api/v1/policy'],
    ['POST', '/api/v1/usecases'],
    ['POST', '/api/v1/agents/a1/runs'],
  ])
    assert.ok(isIdempotentWrite(method, path), `${method} ${path}`);
  for (const [method, path] of [
    ['GET', '/api/v1/runs'],
    ['POST', '/api/v1/api-keys'],
    ['POST', '/api/v1/webhooks'],
    ['POST', '/api/v1/runsx'],
    ['POST', '/api/v1/auth/login'],
  ])
    assert.ok(!isIdempotentWrite(method, path), `${method} ${path}`);
});

// @req INV-03
test('only a queued or running run is active', () => {
  for (const status of ['queued', 'running']) assert.ok(isActiveRun({ status }));
  for (const status of ['completed', 'failed', 'cancelled', 'interrupted', undefined])
    assert.ok(!isActiveRun({ status }));
});
