import { generateKeyPairSync } from 'node:crypto';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import JSZip from 'jszip';
import { TestService } from './harness.ts';
import { demoScope } from '../apps/server/src/store.ts';

const DAY = 86400000;
let service: TestService;
let t: Record<string, string>;
const call = (method: string, path: string, token?: string, body?: unknown) =>
  service.request(method, path, token, body);
const html = async (path: string, token: string) => {
  const r = await service.app.inject({
    method: 'GET',
    url: '/api/v1' + path,
    headers: { authorization: 'Bearer ' + token },
  });
  return {
    status: r.statusCode,
    type: String(r.headers['content-type']),
    csp: String(r.headers['content-security-policy']),
    text: r.body,
  };
};
// The database clock can trail this process by milliseconds, so a "closed" period ends a little in the past.
// The end of a just-closed period. The server checks it against its own clock, but events carry the database's time;
// a remote test database may run ahead, so wait out that lead too.
const closed = async () => {
  const db = await service.c.store.pool.query(`SELECT extract(epoch FROM clock_timestamp()) * 1000 AS t`);
  const lead = Math.max(0, Number(db.rows[0].t) - Date.now());
  await new Promise(resolve => setTimeout(resolve, 1200 + lead));
  return new Date(Date.now() - 1000).toISOString();
};
const start = (days: number) => new Date(Date.now() - days * DAY).toISOString();

before(async () => {
  service = await TestService.start();
  t = {
    admin: await service.login('admin'),
    employee: await service.login('employee'),
    reviewer: await service.login('reviewer'),
  };
  await service.enableTestModel(t.admin);
  const user = service.c.auth.newHuman(
    { id: 'quinn', name: 'Quinn QA', role: 'employee', password: service.password },
    demoScope,
  );
  await service.c.store.put('user', user, demoScope);
  const assigned = await call('PUT', '/users/quinn/roles', t.admin, {
    roles: ['qa'],
    reason: 'QA reviewer',
    password: service.password,
  });
  assert.equal(assigned.status, 200, JSON.stringify(assigned.body));
  t.qa = await service.login('quinn');
});
after(() => service.close());

// @req FR-05 INV-01
test('only the QA role reviews; the administrator may read but not sign', async () => {
  const range = `?from=${start(1)}&to=${await closed()}`;
  for (const token of [t.admin, t.employee, t.reviewer])
    assert.equal((await call('GET', '/audit-reviews/summary' + range, token)).status, 403);
  assert.equal((await call('GET', '/audit-reviews', t.employee)).status, 403);
  assert.equal((await call('GET', '/audit-reviews', t.admin)).status, 200);
  // A QA reviewer is not an administrator and cannot reach chat content or admin routes.
  assert.equal((await call('GET', '/users', t.qa)).status, 403);
  const a = await call('PUT', '/users/reviewer/roles', t.admin, {
    roles: ['qa'],
    reason: 'x'.repeat(3),
    password: service.password,
  });
  assert.equal(a.status, 200);
  const admin = await call('PUT', '/users/admin/roles', t.admin, {
    roles: ['qa'],
    reason: 'Not allowed',
    password: service.password,
  });
  assert.equal(admin.status, 409);
  await call('PUT', '/users/reviewer/roles', t.admin, { roles: [], reason: 'Revert', password: service.password });
});

// @req FR-05 M5-3
test('summary is metadata only and flags what a reviewer must look at', async () => {
  // A failed confirmation, and a change made outside the configured business hours.
  const wrong = await call('PUT', '/users/employee/roles', t.admin, {
    roles: [],
    reason: 'No change',
    password: 'wrong-password',
  });
  assert.equal(wrong.status, 401);
  const dow = ((new Date().getUTCDay() + 6) % 7) + 1;
  const settings = await call('PUT', '/audit-reviews/settings', t.qa, {
    frequencyDays: 7,
    authFailureThreshold: 2,
    businessHours: { startHour: 7, endHour: 19, days: [(dow % 7) + 1], timeZone: 'UTC' },
    reason: 'Weekly review',
    password: service.password,
  });
  assert.equal(settings.status, 200, JSON.stringify(settings.body));
  assert.equal(
    (await call('PUT', '/audit-reviews/settings', t.qa, { ...settings.body, reason: 'No proof' })).status,
    400,
  );
  const marker = 'ZQX-chat-secret';
  await call('POST', '/runs', t.employee, { mode: 'chat', model: 'test', preset: 'general', input: marker });
  const range = `?from=${start(1)}&to=${await closed()}`;
  const { status, body } = await call('GET', '/audit-reviews/summary' + range, t.qa);
  assert.equal(status, 200);
  assert.ok(!JSON.stringify(body).includes(marker));
  const s = body.summary;
  assert.equal(s.chain.verified, true);
  assert.ok(s.byType.some((x: any) => x.type === 'fresh-auth.failed'));
  assert.equal(s.sections.freshAuthFailures.total, 1);
  assert.ok(s.sections.outOfHoursAdmin.total >= 1);
  assert.ok(s.flags.some((f: any) => f.id === 'out-of-hours-admin'));
  assert.ok(!s.flags.some((f: any) => f.id === 'admin-change-without-reason'));
  assert.ok(
    s.sections.privilegedChanges.rows.every((r: any) => Object.keys(r).sort().join() === 'actorId,at,seq,type'),
  );
  const employee = (await service.c.store.get('user', 'employee', demoScope))!;
  await service.c.store.put('user', { ...employee, active: false }, demoScope);
  const again = (await call('GET', '/audit-reviews/summary' + range, t.qa)).body.summary;
  assert.ok(again.flags.some((f: any) => f.id === 'deactivated-user-events'));
  await service.c.store.put('user', employee, demoScope);
  assert.equal(
    (await call('GET', `/audit-reviews/summary?from=${start(1)}&to=${new Date(Date.now() + DAY).toISOString()}`, t.qa))
      .status,
    400,
  );
});

// @req FR-05 FR-21
test('an overdue review notifies the QA reviewer once through the notifier', async () => {
  assert.equal((await call('GET', '/audit-reviews', t.qa)).body.status.overdue, false);
  // Sign an empty period that ended 15 days ago; with a 7 day cadence the next review was due 8 days ago.
  const from = start(20),
    to = start(15);
  const { summary, summaryDigest } = (await call('GET', `/audit-reviews/summary?from=${from}&to=${to}`, t.qa)).body;
  assert.equal(summary.totals.events, 0);
  const old = await call('POST', '/audit-reviews', t.qa, {
    from,
    to,
    summaryDigest,
    findings: [],
    reason: 'Old period',
    password: service.password,
  });
  assert.equal(old.status, 200, JSON.stringify(old.body));
  assert.equal((await call('GET', '/audit-reviews', t.admin)).body.status.overdue, true);
  await service.notifier.tick();
  await service.notifier.tick();
  const titles = async (token: string) =>
    (await call('GET', '/notifications', token)).body.items.filter((n: any) => /overdue/.test(n.title));
  assert.equal((await titles(t.qa)).length, 1);
  assert.equal((await titles(t.admin)).length, 0);
  assert.equal((await titles(t.employee)).length, 0);
  const raised = (await service.c.store.events('demo')).filter(e => e.type === 'audit-review.overdue');
  assert.equal(raised.length, 1);
});

// @req FR-05 FR-06 M2-5 INV-16
test('a sign-off needs fresh authentication, the exact summary, and findings for flags', async () => {
  const to = await closed(),
    from = start(1);
  const { summary, summaryDigest } = (await call('GET', `/audit-reviews/summary?from=${from}&to=${to}`, t.qa)).body;
  assert.ok(summary.flags.some((f: any) => f.severity === 'attention'));
  const sign = (extra: any = {}) =>
    call('POST', '/audit-reviews', t.qa, {
      from,
      to,
      summaryDigest,
      findings: [],
      reason: 'Reviewed the period',
      password: service.password,
      ...extra,
    });
  assert.equal((await sign({ password: 'wrong-password' })).status, 401);
  assert.equal((await sign({ password: undefined })).status, 400);
  assert.equal((await sign({ summaryDigest: 'a'.repeat(64) })).status, 409);
  assert.equal((await sign()).status, 400, 'flags need a recorded finding');
  assert.equal(
    (
      await call('POST', '/audit-reviews', t.admin, {
        from,
        to,
        summaryDigest,
        findings: [],
        reason: 'No',
        password: service.password,
      })
    ).status,
    403,
  );
  const findings = [{ severity: 'observation', text: 'After-hours change was the QA settings update itself.' }];
  assert.equal(
    (await sign({ findings: [{ severity: 'deviation', text: 'Investigate' }], conclusion: 'action-required' })).status,
    400,
  );
  const signed = await sign({ findings, conclusion: 'action-required' });
  assert.equal(signed.body.conclusion, 'action-required');
  assert.ok(Date.parse(signed.body.nextDue) > Date.parse(to));
  assert.equal(signed.status, 200, JSON.stringify(signed.body));
  assert.equal(signed.body.meaning, 'Reviewed');
  const events = (await service.c.store.events('demo')).filter(
    e => e.type === 'audit-review.signed' && e.data.reviewId === signed.body.id,
  );
  assert.equal(events.length, 1);
  assert.equal(events[0].actorId, 'quinn');
  assert.equal(events[0].data.freshAuth.method, 'password');
  // Immutable once written, even for the application role.
  await assert.rejects(
    service.c.store.pool.query(`UPDATE records SET data=data||'{"reason":"changed"}' WHERE kind='audit-review'`),
    /protected/,
  );
  await assert.rejects(
    service.c.store.pool.query(`DELETE FROM records WHERE kind='audit-review'`),
    /permission denied|Protected record/,
  );
  const list = (await call('GET', '/audit-reviews', t.admin)).body;
  assert.equal(list.reviews.length, 2);
  assert.equal((await html('/audit-reviews/' + signed.body.id + '/report?format=ink', t.employee)).status, 403);
  assert.equal((await html('/audit-reviews/' + signed.body.id + '/report?format=ink', t.admin)).status, 503);
  const dir = await mkdtemp(join(tmpdir(), 'pin-periodic-'));
  try {
    const file = join(dir, 'key.pem');
    await writeFile(file, generateKeyPairSync('ed25519').privateKey.export({ type: 'pkcs8', format: 'pem' }), {
      mode: 0o600,
    });
    service.c.config.inkSigningKeyFile = file;
    const archive = await html('/audit-reviews/' + signed.body.id + '/report?format=ink', t.admin);
    assert.equal(archive.status, 200, archive.text.slice(0, 120));
    assert.equal(archive.type, 'application/vnd.opengxp.ink');
    const legacy = list.reviews.find((r: any) => r.id !== signed.body.id);
    assert.equal((await html('/audit-reviews/' + legacy.id + '/report?format=ink', t.admin)).status, 409);
  } finally {
    service.c.config.inkSigningKeyFile = undefined;
    await rm(dir, { recursive: true, force: true });
  }
  const report = await html(`/audit-reviews/${signed.body.id}/report?tz=Europe/Zurich`, t.admin);
  assert.equal(report.status, 200);
  assert.match(report.type, /text\/html/);
  assert.match(report.csp, /script-src 'self'(;|$)/, 'no inline script in the signed report');
  assert.match(report.csp, /style-src 'self' 'unsafe-inline'/);
  for (const text of [
    'Quinn QA',
    'quinn',
    'Reviewed',
    'Reviewed the period',
    'Password re-entered',
    'Europe/Zurich',
    summaryDigest,
    'record digest matches the Trail',
    '@media print',
  ])
    assert.ok(report.text.includes(text), text);
  assert.ok(report.text.includes('After-hours change'));
  assert.equal((await html(`/audit-reviews/${signed.body.id}/report`, t.employee)).status, 403);
  const pdf = await service.app.inject({
    method: 'GET',
    url: `/api/v1/audit-reviews/${signed.body.id}/report?format=pdf`,
    headers: { authorization: 'Bearer ' + t.admin },
  });
  assert.equal(pdf.statusCode, 200);
  assert.equal(pdf.headers['content-type'], 'application/pdf');
  assert.equal(pdf.rawPayload.subarray(0, 5).toString(), '%PDF-');
});

// @req FR-07 FR-06 M2-3 INV-16
test('drafts carry their origin in the staged bytes and approvals bind them', async () => {
  const run = (
    await call('POST', '/runs', t.employee, {
      mode: 'documents',
      model: 'test',
      preset: 'completeness',
      input: 'Synthetic draft',
    })
  ).body;
  const propose = async (format: string, destination: string) =>
    (
      await call('POST', `/runs/${run.id}/proposals`, t.employee, {
        kind: 'document',
        content: 'Synthetic body\nSecond line',
        destination,
        format,
      })
    ).body;
  const md = await propose('md', 'note.md');
  assert.match(md.content, /^---\npin:\n {2}statement: "Generated with AI assistance by Pin"\n {2}run-id: "/);
  assert.ok(md.content.includes(`"${run.id}"`) && md.content.includes('config-digest'));
  const mdBytes = Buffer.from((await call('GET', `/proposals/${md.id}`, t.employee)).body.rawBase64, 'base64');
  assert.equal(mdBytes.toString(), md.content);
  const docx = await propose('docx', 'note.docx');
  const zip = await JSZip.loadAsync(
    Buffer.from((await call('GET', `/proposals/${docx.id}`, t.employee)).body.rawBase64, 'base64'),
  );
  const core = await zip.file('docProps/core.xml')!.async('string');
  const custom = await zip.file('docProps/custom.xml')!.async('string');
  const footer = await Promise.all(
    Object.keys(zip.files)
      .filter(n => /word\/footer/.test(n))
      .map(n => zip.file(n)!.async('string')),
  );
  assert.match(core, /Generated with AI assistance by Pin/);
  assert.ok(core.includes(run.id) && core.includes(run.configHash));
  for (const name of ['PinRunId', 'PinModelRoute', 'PinModelId', 'PinModelProvenanceKind', 'PinConfigDigest'])
    assert.ok(custom.includes(name), name);
  assert.ok(custom.includes(run.configHash));
  assert.ok(footer.join('').includes('Generated with AI assistance by Pin'));
  // The digest approved is the digest of the watermarked bytes.
  const decided = await call('POST', `/proposals/${md.id}/decision`, t.reviewer, {
    decision: 'approve',
    digest: md.digest,
    destination: md.destination,
    reason: 'Checked the draft',
    password: service.password,
    approvalMeaning: 'I reviewed the exact content',
  });
  assert.equal(decided.status, 200, JSON.stringify(decided.body));
  const record = await html(`/proposals/${md.id}/signed-record?tz=Europe/Zurich`, t.employee);
  assert.equal(record.status, 200);
  const reviewerName = (await service.c.store.get('user', 'reviewer', demoScope))!.name;
  for (const text of [
    reviewerName,
    'reviewer',
    'Approved',
    'I reviewed the exact content',
    'Checked the draft',
    'Password re-entered',
    md.digest,
    'Europe/Zurich',
    'Signed (UTC)',
  ])
    assert.ok(record.text.includes(text), text);
  for (const path of [`/proposals/${md.id}/signed-record?format=pdf`, `/runs/${run.id}/evidence?format=pdf`]) {
    const pdf = await service.app.inject({
      method: 'GET',
      url: '/api/v1' + path,
      headers: { authorization: 'Bearer ' + t.employee },
    });
    assert.equal(pdf.statusCode, 200, path);
    assert.equal(pdf.rawPayload.subarray(0, 5).toString(), '%PDF-');
  }
  const bundle = await html(`/runs/${run.id}/evidence?format=html`, t.employee);
  assert.equal(bundle.status, 200);
  for (const text of ['Manifest SHA-256', 'Electronic signature', reviewerName, md.digest, 'No decision signed yet'])
    assert.ok(bundle.text.includes(text), text);
  assert.equal((await html(`/proposals/${md.id}/signed-record`, t.qa)).status, 403);
});
