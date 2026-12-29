import { test } from 'node:test';
import assert from 'node:assert/strict';
import { adminPurpose } from '../apps/web/src/adminChange.ts';

const emptyBody = '44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a';
// @req M2-5 M5-1
test('the admin confirmation purpose matches the server: method plus the full request path', async () => {
  assert.equal(
    await adminPurpose({ method: 'PUT', path: '/admin/budgets/team/t1' }),
    `admin:PUT /api/v1/admin/budgets/team/t1#${emptyBody}`,
  );
  assert.equal(
    await adminPurpose({ method: 'POST', path: '/admin/email/test' }),
    `admin:POST /api/v1/admin/email/test#${emptyBody}`,
  );
});
