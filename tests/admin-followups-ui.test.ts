import { test } from 'node:test';
import assert from 'node:assert/strict';
import { purposes } from '@pin/core';
import { adminPurpose } from '../apps/web/src/adminChange.ts';
import {
  changedLifetime,
  createTokenChange,
  describeMinutes,
  lifetimeChange,
  lifetimeProblem,
  orderTokens,
  revokeTokenChange,
  sessionBounds as webBounds,
  validTokenName,
  type IdentitySettings,
} from '../apps/web/src/identity.ts';
import { sessionBounds as serverBounds } from '../apps/server/src/identity-settings.ts';
import { canResend, resendChange } from '../apps/web/src/emailDelivery.ts';
import { canWaive, cellLabel, validWaiverReason } from '../apps/web/src/qualificationWaiver.ts';
import {
  OUTPUT_CAP_MAX,
  blankDraft,
  draftFromEntry,
  draftPayload,
  outputCapMax,
  routeCap,
  validateDraft,
} from '../apps/web/src/agents/draft.ts';

const settings: IdentitySettings = {
  version: 3,
  allowPassword: false,
  breakGlassAdminId: 'root',
  stepUpRequireMfa: true,
  sessionIdleMinutes: 15,
  sessionAbsoluteHours: 12,
};

// @req M5-1
test('session bounds in the screen are the server bounds', () => {
  assert.deepEqual(webBounds, serverBounds);
});

// @req FR-03
test('lifetimes are checked in the server limits before anything is sent', () => {
  assert.equal(lifetimeProblem(15, 12), undefined);
  assert.equal(lifetimeProblem(5, 1), undefined);
  assert.match(lifetimeProblem(4, 12)!, /5 to 480/);
  assert.match(lifetimeProblem(481, 24)!, /5 to 480/);
  assert.match(lifetimeProblem(15, 0)!, /1 to 24/);
  assert.match(lifetimeProblem(15, 25)!, /1 to 24/);
  assert.match(lifetimeProblem(15.5, 12)!, /whole number/);
  assert.match(lifetimeProblem(Number.NaN, 12)!, /whole number/);
  assert.match(lifetimeProblem(180, 2)!, /cannot be longer/);
  assert.equal(describeMinutes(15), '15 minutes');
  assert.equal(describeMinutes(60), '1 hour');
  assert.equal(describeMinutes(720), '12 hours');
});

// @req FR-03
test('saving the lifetimes keeps every other sign-in choice and binds the settings purpose', async () => {
  assert.equal(changedLifetime(settings, 15, 12), false);
  assert.equal(changedLifetime(settings, 30, 12), true);
  const change = lifetimeChange(settings, 30, 8);
  assert.deepEqual(change.body, {
    version: 3,
    allowPassword: false,
    breakGlassAdminId: 'root',
    stepUpRequireMfa: true,
    sessionIdleMinutes: 30,
    sessionAbsoluteHours: 8,
  });
  assert.equal(await adminPurpose(change), purposes.identitySettings());
});

// @req FR-02
test('SCIM token changes carry the server purposes, and active tokens come first', async () => {
  assert.equal(validTokenName('entra'), true);
  assert.equal(validTokenName('okta-prod-2'), true);
  for (const bad of ['', 'a', 'Entra', '1okta', 'has space', 'x'.repeat(41)]) assert.equal(validTokenName(bad), false);
  const create = createTokenChange('entra', 'idp', () => undefined);
  assert.equal(await adminPurpose(create), purposes.scimTokenCreate('entra'));
  assert.deepEqual(create.body, { name: 'entra', providerId: 'idp' });
  assert.equal(createTokenChange('okta', '', () => undefined).body.providerId, null);
  const token = {
    id: 't1',
    name: 'entra',
    providerId: null,
    createdBy: 'admin',
    createdAt: '2026-10-01',
    revoked: false,
  };
  const revoke = revokeTokenChange({ ...token, revokedAt: null });
  assert.equal(revoke.method, 'DELETE');
  assert.equal(await adminPurpose(revoke), purposes.scimTokenRevoke('t1'));
  const ordered = orderTokens([
    { ...token, id: 'old', revoked: true, revokedAt: '2026-10-02', createdAt: '2026-10-03' },
    { ...token, id: 'a', revokedAt: null, createdAt: '2026-09-01' },
    { ...token, id: 'b', revokedAt: null, createdAt: '2026-09-02' },
  ]);
  assert.deepEqual(
    ordered.map(t => t.id),
    ['b', 'a', 'old'],
  );
});

// @req FR-21 M4-5
test('only an uncertain delivery that was not resent is offered a resend', async () => {
  const row = { id: 'm1', category: 'decisions', status: 'uncertain', attempts: 1, error: null, createdAt: 'x' };
  assert.equal(canResend(row), true);
  assert.equal(canResend({ ...row, resentAs: 'm1:r2' }), false);
  assert.equal(canResend({ ...row, status: 'sent' }), false);
  const change = resendChange({ ...row, to: 'a@example.test' });
  assert.equal(change.path, '/admin/email/deliveries/m1/resend');
  assert.match(change.label, /a@example.test/);
  assert.match(await adminPurpose(change), /^admin:POST \/api\/v1\/admin\/email\/deliveries\/m1\/resend#[0-9a-f]{64}$/);
});

// @req INV-15 FR-09
test('a waiver is offered to QA who did not run the tests, and a waived cell is named as waived', () => {
  const candidate = { configDigest: 'cfg', awaiting: [{ testsetId: 's1', missing: 'second-person review' }] };
  const results = [{ testsetId: 's1', configDigest: 'cfg', runBy: 'runner' }];
  assert.equal(canWaive({ id: 'qa1', roles: ['qa'] }, candidate, 's1', results), true);
  assert.equal(canWaive({ id: 'runner', roles: ['qa'] }, candidate, 's1', results), false, 'the runner');
  assert.equal(canWaive({ id: 'qa1', roles: ['privacy'] }, candidate, 's1', results), false, 'no QA duty');
  assert.equal(canWaive({ id: 'qa1' }, candidate, 's1', results), false);
  assert.equal(canWaive({ id: 'qa1', roles: ['qa'] }, candidate, 's2', results), false, 'nothing awaited');
  assert.equal(
    canWaive({ id: 'runner', roles: ['qa'] }, candidate, 's1', [{ ...results[0], configDigest: 'other' }]),
    true,
  );
  assert.equal(validWaiverReason('too short'), false);
  assert.equal(validWaiverReason('Verified by QA in the controlled system'), true);
  const waivers = [{ id: 'w', testsetId: 's1', configDigest: 'cfg', waivedBy: 'qa1', reason: 'r', createdAt: 'x' }];
  assert.equal(cellLabel(candidate, 's1', waivers), 'passed, awaiting review');
  assert.equal(cellLabel({ configDigest: 'cfg', awaiting: [] }, 's1', waivers), 'waived by qa1');
  assert.equal(cellLabel({ configDigest: 'cfg', awaiting: [] }, 's1', []), 'passed and reviewed');
  assert.equal(
    cellLabel({ ...candidate, awaiting: [{ testsetId: 's1', missing: 'passing result' }] }, 's1', []),
    'no passing result',
  );
});

// @req FR-18 FR-19
test('the agent output limit stays within the route cap and is sent as a number, or null to clear it', () => {
  const valid = {
    ...blankDraft,
    name: 'Summariser',
    description: 'Short summaries',
    instructions: 'Answer briefly with synthetic text.',
    reason: 'Needed',
    password: 'x',
  };
  assert.deepEqual(validateDraft(valid, 1024), {}, 'empty is fine');
  assert.deepEqual(validateDraft({ ...valid, maxOutputTokens: '512' }, 1024), {});
  assert.deepEqual(validateDraft({ ...valid, maxOutputTokens: '1024' }, 1024), {});
  assert.match(validateDraft({ ...valid, maxOutputTokens: '1025' }, 1024).maxOutputTokens!, /16 to 1024/);
  assert.match(validateDraft({ ...valid, maxOutputTokens: '15' }, 1024).maxOutputTokens!, /16 to 1024/);
  assert.match(validateDraft({ ...valid, maxOutputTokens: '12.5' }, undefined).maxOutputTokens!, /whole number/);
  assert.match(validateDraft({ ...valid, maxOutputTokens: 'abc' }).maxOutputTokens!, /16 to 400000/);
  assert.equal(validateDraft({ ...valid, maxOutputTokens: '400000' }).maxOutputTokens, undefined, 'no route named');
  assert.equal(outputCapMax(undefined), OUTPUT_CAP_MAX);
  assert.equal(outputCapMax(9_999_999), OUTPUT_CAP_MAX);
  const routes = [{ route: 'test', maxOutputTokens: 1024 }, { route: 'other' }];
  assert.equal(routeCap(routes, 'test'), 1024);
  assert.equal(routeCap(routes, 'other'), undefined);
  assert.equal(routeCap(routes, ''), undefined, 'Auto has no single cap');
  assert.equal(draftPayload({ ...valid, maxOutputTokens: ' 512 ' }, []).maxOutputTokens, 512);
  assert.equal(draftPayload(valid, []).maxOutputTokens, null);
  assert.equal(draftFromEntry({ ...valid, maxOutputTokens: 256 }).maxOutputTokens, '256');
  assert.equal(draftFromEntry({ ...valid, maxOutputTokens: null }).maxOutputTokens, '');
});
