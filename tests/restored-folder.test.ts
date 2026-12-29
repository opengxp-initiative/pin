import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pickRestored } from '../apps/web/src/folderRestore.ts';

const now = Date.parse('2026-10-04T20:00:00Z');

// @req INV-05 M3-3
test('after a relaunch Documents shows the restored folder that stays open longest, never an expired one', () => {
  const status = {
    deviceId: 'device-1',
    folders: [
      { grantId: 'old', label: 'expired', expiresAt: '2026-10-04T19:00:00Z' },
      { grantId: 'a', label: 'click-folder', expiresAt: '2026-10-04T21:47:58Z' },
      { grantId: 'b', label: 'later', expiresAt: Date.parse('2026-10-04T23:00:00Z') },
    ],
  };
  assert.deepEqual(pickRestored(status, now), {
    grantId: 'b',
    label: 'later',
    expiresAt: '2026-10-04T23:00:00.000Z',
    deviceId: 'device-1',
  });
  assert.equal(pickRestored({ deviceId: 'd', folders: [status.folders[0]] }, now), undefined);
  assert.equal(pickRestored({ deviceId: 'd', folders: [] }, now), undefined);
});
