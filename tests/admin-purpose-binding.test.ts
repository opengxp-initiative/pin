// SR-20: an SSO step-up ticket for an administrator change is bound to the body, not only to method and path.
process.env.PIN_SCHEDULER = 'off';
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { adminBodyDigest, purposes } from '@pin/core';
import { adminPurpose } from '../apps/web/src/adminChange.ts';
import { Sso } from './oidc-support.ts';
import type { Persona } from './oidc-mock.ts';

let sso: Sso;
let ssoAdmin: string;
const persona: Persona = { sub: 'adm-sr20', email: 'admin@corp.example' };

before(async () => {
  sso = await Sso.start();
  const admin = await sso.service.login('admin');
  await sso.admin(admin, 'PUT', '/identity/users/admin/email', { email: persona.email });
  assert.equal((await sso.setProvider(admin)).status, 200);
  ssoAdmin = (await sso.login(persona)).body.token;
});
after(() => sso.close());

async function ticketFor(purpose: string) {
  const landing = await sso.browse('/auth/step-up/start', persona, { purpose }, ssoAdmin);
  return (await sso.redeem(landing)).body.ticket as string;
}

// @req M5-1 INV-04
test('SR-20 the confirmation digest ignores key order, reason and proof, and the web client builds the same purpose', async () => {
  const a = await adminBodyDigest({ resetDay: 3, utcOffsetMinutes: 0, reason: 'x', password: 'p' });
  const b = await adminBodyDigest({ utcOffsetMinutes: 0, resetDay: 3, proof: { kind: 'oidc', ticket: 't' } });
  assert.equal(a, b);
  assert.notEqual(a, await adminBodyDigest({ resetDay: 4, utcOffsetMinutes: 0 }));
  const change = { method: 'PUT' as const, path: '/admin/budget-settings', body: { resetDay: 3, utcOffsetMinutes: 0 } };
  assert.equal(await adminPurpose(change), purposes.adminChange('PUT', '/api/v1/admin/budget-settings', a));
});

// @req M5-1 INV-04
test('SR-20 a ticket confirmed for one admin change body cannot carry another body', async () => {
  const send = (resetDay: number, ticket: string, reason = 'Synthetic bound change') =>
    sso.service.request('PUT', '/admin/budget-settings', ssoAdmin, {
      resetDay,
      utcOffsetMinutes: 0,
      reason,
      proof: { kind: 'oidc', ticket },
    });
  const path = '/api/v1/admin/budget-settings';
  const forThree = await ticketFor(
    purposes.adminChange('PUT', path, await adminBodyDigest({ resetDay: 3, utcOffsetMinutes: 0 })),
  );
  const swapped = await send(9, forThree);
  assert.equal(swapped.status, 403);
  assert.match(swapped.body.error, /does not match this action/);
  const again = await ticketFor(
    purposes.adminChange('PUT', path, await adminBodyDigest({ resetDay: 3, utcOffsetMinutes: 0 })),
  );
  // The reason is typed freely after confirming; it is not part of the binding.
  const saved = await send(3, again, 'A reason typed after confirming');
  assert.equal(saved.status, 200, JSON.stringify(saved.body));
  assert.equal(saved.body.resetDay, 3);
});
