import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DesktopAudit, type AuditReport, type CargoGraph } from '../scripts/desktop-audit.ts';

const warning = { package: { name: 'glib', version: '0.18.5' }, advisory: { id: 'RUSTSEC-2024-0429' } };
const audit: AuditReport = { vulnerabilities: { list: [] }, warnings: { unsound: [warning] } };
const graph: CargoGraph = {
  packages: [
    { id: 'pin', name: 'pin-desktop', version: '0.1.0' },
    { id: 'glib-old', name: 'glib', version: '0.18.5' },
    { id: 'glib-fixed', name: 'glib', version: '0.22.10' },
  ],
  resolve: {
    root: 'pin',
    nodes: [
      { id: 'pin', dependencies: [] },
      { id: 'glib-old', dependencies: [] },
    ],
  },
};

// @req FR-33
test('desktop audit excludes unbuilt lockfile packages and rejects a warning newly reachable through a dependency', () => {
  assert.deepEqual(DesktopAudit.exposure(audit, graph), []);
  const exposed = structuredClone(graph);
  exposed.resolve.nodes[0].dependencies = ['glib-old'];
  assert.deepEqual(DesktopAudit.exposure(audit, exposed), [warning]);
  const transitive = structuredClone(exposed);
  transitive.packages.push({ id: 'middle', name: 'middle', version: '1.0.0' });
  transitive.resolve.nodes.push({ id: 'middle', dependencies: ['glib-old', 'pin'] });
  transitive.resolve.nodes[0].dependencies = ['middle'];
  assert.deepEqual(DesktopAudit.exposure(audit, transitive), [warning]);
});

// @req FR-33
test('desktop audit checks exact package versions and every RustSec finding category', () => {
  const fixed = structuredClone(graph);
  fixed.resolve.nodes[0].dependencies = ['glib-fixed'];
  fixed.resolve.nodes.push({ id: 'glib-fixed', dependencies: [] });
  assert.deepEqual(DesktopAudit.exposure(audit, fixed), []);
  const exposed = structuredClone(graph);
  exposed.resolve.nodes[0].dependencies = ['glib-old'];
  const reports: AuditReport[] = [
    { vulnerabilities: { list: [warning] }, warnings: {} },
    { vulnerabilities: { list: [] }, warnings: { unmaintained: [warning] } },
    { vulnerabilities: { list: [] }, warnings: { notice: [warning] } },
  ];
  for (const report of reports) assert.deepEqual(DesktopAudit.exposure(report, exposed), [warning]);
});

// @req FR-33
test('desktop audit fails closed for missing roots, dependency nodes and package metadata', () => {
  const noRoot = structuredClone(graph);
  noRoot.resolve.root = 'missing';
  assert.throws(() => DesktopAudit.exposure(audit, noRoot), /no root/);
  const missing = structuredClone(graph);
  missing.resolve.nodes[0].dependencies = ['missing'];
  assert.throws(() => DesktopAudit.exposure(audit, missing), /Incomplete Cargo graph/);
  const noPackage = structuredClone(graph);
  noPackage.packages = [];
  assert.throws(() => DesktopAudit.exposure(audit, noPackage), /Incomplete Cargo graph/);
});

// @req FR-33
test('desktop audit distinguishes disabled features, keeps yanked findings and refuses missing tree data', () => {
  const checked = structuredClone(graph);
  checked.resolve.nodes[0].dependencies = ['glib-old', 'glib-fixed'];
  checked.resolve.nodes.push({ id: 'glib-fixed', dependencies: [] });
  const active = 'pin-desktop v0.1.0 (local)\nglib v0.22.10';
  assert.deepEqual(DesktopAudit.exposure(audit, checked, active), []);
  const yanked = { ...warning, advisory: null, kind: 'yanked' };
  assert.deepEqual(
    DesktopAudit.exposure({ ...audit, warnings: { yanked: [yanked] } }, checked, active + '\nglib v0.18.5'),
    [yanked],
  );
  for (const invalid of ['', 'pin-desktop v0.1.0', 'pin-desktop v0.1.0\nother v1.2.3'])
    assert.throws(() => DesktopAudit.exposure(audit, checked, invalid));
});
