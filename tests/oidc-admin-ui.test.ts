import { test } from 'node:test';
import assert from 'node:assert/strict';
import { purposes } from '@pin/core';
import { providerChange, removeProvider, providerPath } from '../apps/web/src/console/providerChange.ts';
import { pages, searchPages } from '../apps/web/src/console/catalog.ts';
import { Sso } from './oidc-support.ts';

function formFor(preset: string) {
  const form = new FormData();
  for (const [name, value] of Object.entries({
    id: 'corporate',
    name: 'Corporate',
    preset,
    tenant: 'tenant.example',
    credentialRef: 'identity',
    clientId: 'test',
    issuer: 'https://example.org',
    hd: 'company.test',
    client_secret: 'unused',
    enabled: 'on',
  }))
    form.set(name, value);
  return form;
}

// @req FR-01 FR-26
test('console search finds the provider editor and presets send only their own settings', () => {
  for (const term of ['entra', 'oidc', 'google', 'identity provider'])
    assert(searchPages(pages, term).some(page => page.id === 'sign-in'));
  for (const preset of ['entra', 'google', 'oidc']) {
    const change = providerChange(formFor(preset));
    assert.equal(change.method, 'POST');
    assert.equal(change.purpose, purposes.identityProvider('corporate'));
    assert.equal('client_secret' in change.body, false);
    assert.equal('tenant' in change.body, preset === 'entra');
    assert.equal('hd' in change.body, preset === 'google');
    assert.equal('issuer' in change.body, preset === 'oidc');
  }
  const form = formFor('oidc');
  form.set('credentialRef', 'bad input!');
  assert.throws(() => providerChange(form), /credential/);
  form.set('credentialRef', 'ref');
  form.set('provisioning', 'jit');
  assert.throws(() => providerChange(form), /domain/);
  form.set('domains', 'one.test, two.test');
  for (let i = 0; i < 2; i++) {
    form.append('group', 'qa');
    form.append('role', 'qa');
  }
  assert.throws(() => providerChange(form), /distinct/);
});

// @req FR-01 FR-26
test('provider changes require fresh proof and reject stale edits and removals', async t => {
  const sso = await Sso.start();
  t.after(() => sso.close());
  const admin = await sso.service.login('admin');
  const form = formFor('oidc');
  form.set('issuer', sso.provider().issuer);
  const create = providerChange(form);
  const send = (change: typeof create) => sso.admin(admin, change.method, change.path, change.body);
  const missing = await sso.service.request('POST', providerPath, admin, {
    ...create.body,
    reason: 'Synthetic provider',
  });
  assert.notEqual(missing.status, 200);
  const provider = await send(create);
  assert.equal(provider.status, 200);
  form.set('id', 'cannot-change');
  form.set('name', 'Revised');
  const edit = providerChange(form, provider.body);
  assert.equal(edit.body.id, 'corporate');
  const changed = await send(edit);
  assert.equal(changed.status, 200);
  assert.equal((await send(edit)).status, 409);
  assert.equal((await send(removeProvider(provider.body))).status, 409);
  assert.equal((await send(removeProvider(changed.body))).status, 200);
});
