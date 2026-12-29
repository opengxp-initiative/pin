import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  bindingFor,
  bindingLine,
  nextAction,
  signOutWarning,
  type NativeStatus,
} from '../apps/web/src/proposalBinding.ts';

const now = Date.parse('2026-10-04T12:00:00Z');
const later = '2026-10-04T14:00:00Z';
const proposal = { deviceId: 'dev-1', grantId: 'g-1', folderLabel: 'pin-synthetic-docs' };
const mac = (folders: NativeStatus['folders'], deviceId = 'dev-1'): NativeStatus => ({ deviceId, folders });
const decide = (native: NativeStatus | 'error' | undefined, extra = {}) =>
  bindingFor({ proposal, native, folderChanged: false, now, deviceName: 'Pin on Studio', ...extra });

// @req FR-26 INV-05
test('an open, live folder with the approved grant is ready to write', () => {
  const binding = decide(mac([{ grantId: 'g-1', label: 'pin-synthetic-docs', expiresAt: later }]));
  assert.equal(bindingLine(binding), 'Approved — ready to write on this Mac');
  assert.equal(nextAction(binding, true), 'execute');
});

// @req FR-26 INV-05
test('no open folder asks to open the named folder again', () => {
  const binding = decide(mac([]));
  assert.equal(bindingLine(binding), 'Approved — open folder ‘pin-synthetic-docs’ again to continue');
  assert.equal(nextAction(binding, true), 'choose');
  const expired = decide(mac([{ grantId: 'g-1', label: 'pin-synthetic-docs', expiresAt: '2026-10-04T11:00:00Z' }]));
  assert.equal(expired.kind, 'reopen');
});

// @req FR-26 INV-05
test('the same folder open under a new grant offers re-binding', () => {
  const binding = decide(mac([{ grantId: 'g-2', label: 'pin-synthetic-docs', expiresAt: later }]));
  assert.deepEqual(binding, { kind: 'rebind', grantId: 'g-2', label: 'pin-synthetic-docs' });
  assert.equal(nextAction(binding, true), 'rebind');
});

// @req FR-26 INV-05
test('a folder the Mac proved different needs a new review', () => {
  const binding = decide(mac([{ grantId: 'g-2', label: 'pin-synthetic-docs', expiresAt: later }]), {
    folderChanged: true,
  });
  assert.equal(bindingLine(binding), 'Folder changed since approval — request a new review');
  assert.equal(nextAction(binding, true), 'review');
});

// @req FR-26 INV-05
test('a draft prepared on another device says so, and offers a new review only on a Mac', () => {
  const binding = decide(mac([], 'dev-2'));
  assert.equal(
    bindingLine(binding),
    'Approved on another Mac (‘Pin on Studio’). Writes happen on the device that prepared the draft.',
  );
  assert.equal(nextAction(binding, true), 'review');
  assert.equal(nextAction(decide(undefined), false), undefined);
  assert.equal(decide(undefined).kind, 'web');
});

// @req FR-26 INV-05
test('drafts without a folder binding and unreadable status offer no write', () => {
  assert.equal(bindingFor({ proposal: {}, native: mac([]), folderChanged: false, now }).kind, 'unbound');
  assert.equal(nextAction(decide('error'), true), undefined);
});

// @req FR-26 INV-05
test('the sign-out warning counts approved drafts and promises they keep waiting', () => {
  assert.equal(signOutWarning(0), undefined);
  assert.equal(
    signOutWarning(1),
    'You have 1 approved draft waiting to be written. It stays waiting and you can finish after signing back in.',
  );
  assert.match(signOutWarning(3)!, /^You have 3 approved drafts waiting to be written\. They stay waiting/);
});
