import { test } from 'node:test';
import assert from 'node:assert/strict';
import { describeRoute, routeOption } from '../apps/web/src/models.ts';

const routes = [
  {
    route: 'deepseek',
    modelId: 'deepseek-flash',
    location: 'hosted',
    label: 'deepseek · deepseek-flash · hosted, paid',
  },
  { route: 'local', modelId: 'spark/default', location: 'company-private', label: 'local · spark/default' },
];

// @req FR-17 FR-26
test('a route names its location once: hosted routes are labelled paid without repeating it', () => {
  const describe = (route: string) => describeRoute(routeOption(route, routes as never));
  assert.equal(describe('deepseek'), 'deepseek · deepseek-flash · hosted, paid');
  assert.equal(describe('local'), 'local · spark/default · private');
});
