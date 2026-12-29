// The one egress rule: which approved route may carry a workspace's traffic, and why not.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Policy, ResolvedModelRoute } from '@pin/core';
import { routeRefusal } from '../apps/server/src/model-routing.ts';

const policy = (extra: Partial<Policy> = {}): Policy => ({
  version: 1,
  localOnly: false,
  models: ['private', 'hosted', 'unattested', 'test'],
  presets: [],
  tools: [],
  destinations: [],
  ...extra,
});
const route = (name: string, extra: Partial<ResolvedModelRoute>) =>
  ({ route: name, location: 'hosted', trust: 'provider-contract', ...extra }) as ResolvedModelRoute;
const privateRoute = route('private', { location: 'company-private', trust: 'operator-attested' });
const hosted = route('hosted', {});
const unattested = route('unattested', { location: 'company-private', trust: 'none' });
const testRoute = route('test', { location: 'test', trust: 'none' });

// @req INV-12 M1-3
test('a route outside the policy list is refused whatever its location', () => {
  assert.equal(
    routeRefusal(privateRoute, policy({ models: ['hosted'] }), true),
    'Workspace policy does not permit this model route',
  );
  assert.equal(routeRefusal(hosted, policy(), true), null);
});

// @req INV-12 M1-3
test('local-only admits only company-private, operator-attested routes', () => {
  const local = policy({ localOnly: true });
  const refused = 'Local-only policy requires an approved company-private, operator-attested route';
  assert.equal(routeRefusal(privateRoute, local, true), null);
  assert.equal(routeRefusal(hosted, local, true), refused);
  assert.equal(routeRefusal(unattested, local, true), refused);
  assert.equal(routeRefusal(testRoute, local, true), refused);
});

// @req INV-12
test('the synthetic test route needs its switch', () => {
  assert.equal(routeRefusal(testRoute, policy(), true), null);
  assert.equal(routeRefusal(testRoute, policy(), false), 'Test provider disabled');
});
