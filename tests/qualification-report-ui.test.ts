import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Actor } from '@pin/core';
import type { IqOqBundle } from '@pin/sdk/types';
import { pagesFor, searchPages } from '../apps/web/src/console/catalog.ts';
import { reportPath, reportStatus } from '../apps/web/src/console/qualificationReport.ts';
import { adminPurpose } from '../apps/web/src/adminChange.ts';

const id = 'c837b80c-4927-414f-9f2d-0043fb15ef9c';
const summary = { id, resultDigest: 'a'.repeat(64), verdict: 'fail' as const };
const bundle: IqOqBundle = {
  manifest: { ...summary, kind: 'pin.iq-oq', version: 2 },
  manifestDigest: 'b'.repeat(64),
  attestation: null,
};

// @req FR-26 FR-28
test('only quality administrators can find the witness retry, which binds fresh proof to the report', async () => {
  const actor: Actor = { id: 'a', name: 'Alex', workspace: 'demo', role: 'employee', roles: ['qa'], scopes: [] };
  const find = (user: Actor) => searchPages(pagesFor(user), 'iq oq').map(p => p.id);
  assert.deepEqual(find(actor), []);
  assert.deepEqual(find({ ...actor, adminAreas: ['quality'] }), ['qualification-reports']);
  assert.deepEqual(find({ ...actor, role: 'admin' }), ['qualification-reports']);
  const retry = reportStatus(summary, bundle).retry;
  assert.ok(retry);
  assert.equal(retry.path, '/admin/iq-oq/reports/' + id + '/attest');
  assert.equal(retry.method, 'POST');
  assert.deepEqual(retry.body, {});
  assert.notEqual(await adminPurpose(retry), await adminPurpose({ ...retry, path: retry.path.replace(id, 'other') }));
});

// @req FR-28 INV-07
test('signed, legacy, malformed and mismatched reports cannot offer the signing action', () => {
  const anchor = { signature: 'present', statement: 'anchor' };
  const event = { seq: 1, payload: 'data', hash: 'hash', prevHash: 'previous' };
  assert.equal(reportStatus(summary, { ...bundle, attestation: { anchor, event } }).retry, undefined);
  assert.equal(
    reportStatus(summary, { ...bundle, manifest: { ...bundle.manifest, version: 1, anchor } }).retry,
    undefined,
  );
  assert.throws(() => reportStatus(summary, { ...bundle, manifest: { ...bundle.manifest, version: 3 } }));
  assert.throws(() => reportStatus({ ...summary, verdict: 'pass' }, bundle));
  assert.throws(() => reportStatus({ ...summary, resultDigest: 'other' }, bundle));
  assert.throws(() => reportStatus({ ...summary, id: 'other' }, bundle));
  assert.throws(() => reportPath('../id'));
});
