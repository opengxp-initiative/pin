import assert from 'node:assert/strict';
import test from 'node:test';
import type { Actor } from '@pin/core';
import { consolePageOf, groups, pages, pagesFor, searchPages } from '../apps/web/src/console/catalog.ts';

const actor = (role: Actor['role'], roles: Actor['roles'] = [], adminAreas: Actor['adminAreas'] = []): Actor => ({
  id: 'u1',
  name: 'Ada Novak',
  role,
  roles,
  adminAreas,
  workspace: 'demo',
  scopes: [],
});
const ids = (list: { id: string }[]) => list.map(page => page.id);

// @req FR-26
test('every console page has a unique id and belongs to a listed group', () => {
  assert.equal(new Set(ids(pages)).size, pages.length);
  for (const page of pages)
    assert.ok(
      groups.some(group => group.id === page.group),
      page.id,
    );
});

// @req FR-26
test('full administrators see every page; area and duty holders see Home and their own pages', () => {
  assert.equal(pagesFor(actor('admin')).length, pages.length);
  assert.deepEqual(ids(pagesFor(actor('employee', ['qa']))), ['home', 'audit-review']);
  assert.deepEqual(ids(pagesFor(actor('employee', ['legal']))), ['home', 'retention']);
  assert.deepEqual(ids(pagesFor(actor('reviewer', ['privacy']))), ['home', 'retention', 'privacy']);
  assert.deepEqual(ids(pagesFor(actor('employee', [], ['budgets']))), ['home', 'people', 'budgets']);
  assert.deepEqual(ids(pagesFor(actor('employee', [], ['people']))), ['home', 'people', 'groups']);
  assert.deepEqual(ids(pagesFor(actor('employee', [], ['models']))), [
    'home',
    'groups',
    'model-access',
    'tools',
    'private-chat',
    'models',
  ]);
  assert.deepEqual(pagesFor(actor('employee')), []);
  assert.deepEqual(pagesFor(undefined), []);
});

// @req FR-26
test('search matches labels, groups and keywords, and needs every word', () => {
  assert.deepEqual(ids(searchPages(pages, 'scim tokens')), ['provisioning']);
  assert.deepEqual(ids(searchPages(pages, 'Legal hold')), ['retention']);
  assert.ok(ids(searchPages(pages, 'integrations')).includes('api-keys'));
  assert.deepEqual(searchPages(pages, '   '), []);
  assert.deepEqual(searchPages(pages, 'scim nonsense'), []);
  // A duty holder cannot find pages they cannot open.
  assert.deepEqual(searchPages(pagesFor(actor('employee', ['qa'])), 'scim tokens'), []);
});

// @req FR-26
test('links and notifications name the console and, optionally, a page', () => {
  assert.equal(consolePageOf('admin'), '');
  assert.equal(consolePageOf('admin/audit-review'), 'audit-review');
  assert.equal(consolePageOf('review'), undefined);
  assert.equal(consolePageOf('administration'), undefined);
});
