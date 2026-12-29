import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { TestService } from './harness.ts';
import { createServer } from '../apps/server/src/index.ts';
import { demoScope } from '../apps/server/src/store.ts';
import { encryptLegacyContent } from '../apps/server/src/content-migration.ts';
import { loadKeyRing } from '@pin/content-crypto/keys';
import { ContentCrypto } from '@pin/content-crypto';

const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const ERASED = 'Content erased under the retention policy';

async function chat(service: TestService, token: string, input: string, conversationId?: string) {
  const created = await service.request('POST', '/runs', token, {
    mode: 'chat',
    model: 'test',
    preset: 'general',
    input,
    conversationId,
  });
  assert.equal(created.status, 200, JSON.stringify(created.body));
  for (let i = 0; i < 100; i++) {
    const { run } = (await service.request('GET', '/runs/' + created.body.id, token)).body;
    if (run.status === 'completed') return run;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error('Run did not complete');
}

async function rawText(service: TestService) {
  const pool = service.c.store.pool;
  const records = (await pool.query('SELECT data::text AS t FROM records')).rows.map(r => r.t);
  const events = (await pool.query('SELECT data::text AS d, payload_text AS p FROM events')).rows;
  return [...records, ...events.map(e => e.d), ...events.map(e => e.p)].join('\n');
}

async function chainIntact(service: TestService) {
  const rows = (
    await service.c.store.pool.query('SELECT workspace,hash,prev_hash,payload_text FROM events ORDER BY seq')
  ).rows;
  const last = new Map<string, string>();
  for (const row of rows) {
    const prior = last.get(row.workspace) ?? '0'.repeat(64);
    if (row.prev_hash !== prior || row.hash !== sha(prior + '\n' + row.payload_text)) return false;
    last.set(row.workspace, row.hash);
  }
  return true;
}

const erase = (service: TestService, token: string, id: string, password = service.password) =>
  service.request('DELETE', `/conversations/${id}/content`, token, { password });

const holdRecord = (userId: string, active: boolean) => ({
  id: 'hold-1',
  workspace: demoScope.workspace,
  scope: { type: 'user', id: userId },
  reason: 'Synthetic hold',
  active,
  setBy: 'lena',
  setAt: new Date().toISOString(),
});

// @req INV-13 M1-1
test('ordinary chat content is stored as ciphertext and read back transparently', async () => {
  const service = await TestService.start();
  try {
    const admin = await service.login('admin');
    const employee = await service.login('employee');
    await service.enableTestModel(admin);
    const marker = 'MARKER-' + randomBytes(6).toString('hex');
    const run = await chat(service, employee, `Plain question ${marker}`);
    assert.match(run.output, new RegExp(marker));
    assert.equal(run.input, `Plain question ${marker}`);

    assert.ok(!(await rawText(service)).includes(marker), 'plaintext reached records or events');
    const stored = (await service.c.store.pool.query(`SELECT data FROM records WHERE kind='run' AND id=$1`, [run.id]))
      .rows[0].data;
    assert.equal(stored.input.$sealed, 'v1');
    assert.equal(stored.sessionEntries.$sealed, 'v1');
    assert.equal(stored.input.digest, sha(stored.input.ct));
    assert.equal(stored.profile, 'ordinary');

    const events = (await service.request('GET', `/runs/${run.id}/events`, employee)).body;
    assert.ok(JSON.stringify(events).includes(marker), 'events decrypt for the owner');
    const created = events.find((e: any) => e.type === 'run.created');
    assert.equal(created.data.input, `Plain question ${marker}`);
    assert.match(created.payload, /"\$sealed":"v1"/);
    const conversations = (await service.request('GET', '/conversations', employee)).body;
    assert.equal(conversations[0].title, `Plain question ${marker}`);
    const found = (await service.request('GET', `/search?q=${marker}`, employee)).body;
    assert.ok(found.some((hit: any) => hit.runId === run.id || hit.conversationId === run.conversationId));
    // An idempotent retry stores the run it returned; that copy is sealed too.
    const keyed = 'KEYED-' + randomBytes(6).toString('hex');
    const body = { mode: 'chat', model: 'test', preset: 'general', input: keyed };
    const first = await service.request('POST', '/runs', employee, body, { 'idempotency-key': 'key-' + keyed });
    const replay = await service.request('POST', '/runs', employee, body, { 'idempotency-key': 'key-' + keyed });
    assert.equal(replay.body.id, first.body.id);
    assert.equal(replay.body.input, keyed);
    assert.ok(!(await rawText(service)).includes(keyed), 'idempotency record holds ciphertext');
    assert.ok(await chainIntact(service));
  } finally {
    await service.close();
  }
});

// @req M1-2 INV-01
test('another user and another workspace never receive the content or text derived from it', async () => {
  const service = await TestService.start();
  try {
    const admin = await service.login('admin');
    const employee = await service.login('employee');
    const reviewer = await service.login('reviewer');
    await service.enableTestModel(admin);
    const marker = 'PRIVATE-' + randomBytes(6).toString('hex');
    const run = await chat(service, employee, `Question ${marker}`);
    for (const token of [reviewer, admin]) {
      for (const path of [`/runs/${run.id}`, `/runs/${run.id}/events`, `/conversations/${run.conversationId}`]) {
        const response = await service.request('GET', path, token);
        assert.ok([403, 404].includes(response.status), `${path} -> ${response.status}`);
        assert.ok(!JSON.stringify(response.body).includes(marker));
      }
      assert.deepEqual((await service.request('GET', '/conversations', token)).body, []);
      assert.deepEqual((await service.request('GET', `/search?q=${marker}`, token)).body, []);
      assert.equal((await erase(service, token, run.conversationId)).status, 404);
    }
  } finally {
    await service.close();
  }
});

// @req INV-13 FR-10 M2-6
test('destroying the key reads as erased, keeps the Trail chain intact and shows erased evidence', async () => {
  const service = await TestService.start();
  try {
    const admin = await service.login('admin');
    const employee = await service.login('employee');
    await service.enableTestModel(admin);
    const marker = 'SHRED-' + randomBytes(6).toString('hex');
    const run = await chat(service, employee, `Question ${marker}`);
    const bundle = (await service.request('GET', `/runs/${run.id}/evidence`, employee)).body;
    assert.equal((await service.request('POST', '/evidence/verify', employee, { bundle })).body.valid, true);

    assert.equal((await erase(service, employee, run.conversationId, 'wrong-password')).status, 401);
    const erased = await erase(service, employee, run.conversationId);
    assert.equal(erased.status, 200, JSON.stringify(erased.body));
    assert.equal(erased.body.erased, true);

    const detail = (await service.request('GET', `/runs/${run.id}`, employee)).body;
    assert.equal(detail.run.erased, true);
    assert.equal(detail.run.input, '');
    assert.equal(detail.run.output, '');
    assert.ok(detail.events.some((e: any) => e.erased && e.type === 'run.created'));
    assert.ok(!JSON.stringify(detail).includes(marker));
    const conversation = (await service.request('GET', `/conversations/${run.conversationId}`, employee)).body;
    assert.equal(conversation.conversation.erased, true);
    assert.equal(conversation.runs[0].erased, true);
    assert.deepEqual((await service.request('GET', `/search?q=${marker}`, employee)).body, []);
    assert.ok(await chainIntact(service), 'the chain verifies over ciphertext after the key is gone');

    const key = (await service.c.store.pool.query('SELECT wrapped_dek,destroyed_at FROM content_keys')).rows[0];
    assert.ok(key.destroyed_at);
    assert.ok(
      key.wrapped_dek.every((byte: number) => byte === 0),
      'wrapped key is overwritten',
    );
    const trail = (await service.request('GET', '/trail', employee)).body;
    assert.ok(trail.some((e: any) => e.type === 'content.erased' && e.data.conversationId === run.conversationId));

    const after = (await service.request('GET', `/runs/${run.id}/evidence`, employee)).body;
    assert.equal(after.manifest.erased, true);
    assert.match(after.report, /Content: erased/);
    const verified = (await service.request('POST', '/evidence/verify', employee, { bundle })).body;
    assert.equal(verified.erased, true);
    assert.deepEqual(verified.issues, [], 'erased is not reported as missing or altered');
    assert.equal((await erase(service, employee, run.conversationId)).status, 200);
    // New work cannot be added to an erased conversation.
    const again = await service.request('POST', '/runs', employee, {
      mode: 'chat',
      model: 'test',
      preset: 'general',
      input: 'More',
      conversationId: run.conversationId,
    });
    assert.equal(again.status, 409);
    assert.ok(ERASED.length > 0);
  } finally {
    await service.close();
  }
});

// @req INV-13 FR-32
test('a replica with a cached key cannot start a turn after another replica erases the chat', async t => {
  const service = await TestService.start();
  t.after(() => service.close());
  const employee = await service.login('employee');
  await service.enableTestModel(await service.login('admin'));
  const { conversationId } = await chat(service, employee, 'First message');
  const store = service.c.store;
  await store.contentKeys.preload('demo', [conversationId]);
  const replica = new ContentCrypto(store.pool, await loadKeyRing(), { trail: store });
  assert.equal((await replica.destroy(demoScope, conversationId, 'user-requested')).erased, true);
  for (const [mode, preset] of [
    ['chat', 'general'],
    ['documents', 'completeness'],
  ]) {
    const result = await service.request('POST', '/runs', employee, {
      conversationId,
      mode,
      preset,
      input: 'Another message',
      model: 'test',
    });
    assert.equal(result.status, 409);
  }
  assert.equal((await store.list('run', demoScope, store.pool, false)).length, 1);
});

// @req INV-13 FR-10
test('a legal hold committing ahead of user erasure protects both the content and the Trail', async t => {
  const service = await TestService.start();
  t.after(() => service.close());
  const employee = await service.login('employee');
  await service.enableTestModel(await service.login('admin'));
  const run = await chat(service, employee, 'Keep this conversation');
  const store = service.c.store;
  const result = await duringHold(service, run.actorId, () => erase(service, employee, run.conversationId));
  assert.equal(result.status, 409);
  assert.equal((await store.get('run', run.id, demoScope))?.input, run.input);
  assert.ok(!(await store.events('demo')).some(event => event.type === 'content.erased'));
});

// @req INV-13 FR-32
test('a legal hold committing during private chat admission prevents the new run', async t => {
  const service = await TestService.start();
  t.after(() => service.close());
  const employee = await service.login('employee');
  await service.enableTestModel(await service.login('admin'));
  const result = await duringHold(service, 'employee', () =>
    service.request('POST', '/runs', employee, {
      mode: 'chat',
      preset: 'general',
      input: 'Private under hold',
      private: true,
    }),
  );
  assert.equal(result.status, 403);
  assert.match(result.body.error, /legal hold/);
  assert.equal((await service.c.store.list('conversation', demoScope)).length, 0);
});

async function duringHold(service: TestService, actorId: string, request: () => ReturnType<typeof erase>) {
  const store = service.c.store;
  let pending!: ReturnType<typeof erase>;
  await store.transaction(async tx => {
    const hold = holdRecord(actorId, true);
    await store.put('legal-hold', hold, demoScope, tx);
    await store.event(
      { ...demoScope, id: hold.setBy },
      'legal-hold.set',
      { holdId: hold.id, scope: hold.scope, reason: hold.reason },
      undefined,
      tx,
    );
    pending = request();
    // Keep the hold uncommitted until the other connection is waiting to append.
    for (let i = 0; i < 500; i++) {
      const waiting = await tx.query(`SELECT 1 FROM pg_locks WHERE locktype='advisory'
        AND classid=710002 AND NOT granted AND database=(SELECT oid FROM pg_database WHERE datname=current_database())`);
      if (waiting.rowCount) return;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.fail('request did not reach the Trail lock');
  });
  return pending;
}

// @req INV-13 FR-10
test('controlled runs and legal holds refuse erasure; the retention hook shreds an expired conversation', async () => {
  const service = await TestService.start();
  try {
    const admin = await service.login('admin');
    const employee = await service.login('employee');
    await service.enableTestModel(admin);
    const me = (await service.request('GET', '/me', employee)).body.actor;

    const controlled = (
      await service.request('POST', '/runs', employee, {
        mode: 'documents',
        model: 'test',
        preset: 'completeness',
        input: 'Controlled synthetic question',
      })
    ).body;
    assert.equal(controlled.status, 'completed');
    assert.equal((await erase(service, employee, controlled.conversationId)).status, 403);
    assert.equal((await service.request('GET', `/runs/${controlled.id}`, employee)).body.run.input, controlled.input);
    assert.ok((await rawText(service)).includes('Controlled synthetic question'), 'controlled content stays plaintext');

    const held = await chat(service, employee, 'Held question');
    await service.c.store.put('legal-hold', holdRecord(me.id, true), demoScope);
    const refused = await erase(service, employee, held.conversationId);
    assert.equal(refused.status, 409);
    assert.match(refused.body.error, /legal hold/);
    assert.notEqual((await service.request('GET', `/runs/${held.id}`, employee)).body.run.erased, true);
    await service.c.store.put('legal-hold', holdRecord(me.id, false), demoScope);

    const expired = await service.c.store.contentKeys.destroy(demoScope, held.conversationId, 'retention-expired');
    assert.deepEqual(expired, { erased: true, reason: 'destroyed' });
    assert.equal((await service.request('GET', `/runs/${held.id}`, employee)).body.run.erased, true);
    assert.equal(
      (await service.c.store.contentKeys.destroy(demoScope, held.conversationId, 'retention-expired')).reason,
      'already-destroyed',
    );
    assert.equal(
      (await service.c.store.contentKeys.destroy(demoScope, 'no-such-conversation', 'retention-expired')).reason,
      'no-key',
    );
  } finally {
    await service.close();
  }
});

// @req INV-08 FR-14
test('a missing or malformed KEK stops startup before the database is touched', async () => {
  const previous = process.env.PIN_CONTENT_KEK_FILE;
  const dir = await mkdtemp(join(tmpdir(), 'pin-kek-'));
  try {
    delete process.env.PIN_CONTENT_KEK_FILE;
    await assert.rejects(createServer(), /PIN_CONTENT_KEK_FILE is required/);
    process.env.PIN_CONTENT_KEK_FILE = join(dir, 'absent');
    await assert.rejects(createServer(), /cannot be read/);
    await writeFile(join(dir, 'short'), randomBytes(16));
    process.env.PIN_CONTENT_KEK_FILE = join(dir, 'short');
    await assert.rejects(createServer(), /exactly 32 random bytes/);
    await writeFile(join(dir, 'hex'), randomBytes(32).toString('hex') + '\n');
    assert.match((await loadKeyRing({ PIN_CONTENT_KEK_FILE: join(dir, 'hex') })).activeId, /^file:/);
  } finally {
    if (previous === undefined) delete process.env.PIN_CONTENT_KEK_FILE;
    else process.env.PIN_CONTENT_KEK_FILE = previous;
    await rm(dir, { recursive: true, force: true });
  }
});

// @req INV-08 FR-14
test('a KEK that does not match the database refuses to start the server', async () => {
  const service = await TestService.start();
  const dir = await mkdtemp(join(tmpdir(), 'pin-kek-'));
  try {
    const employee = await service.login('employee');
    await service.enableTestModel(await service.login('admin'));
    await chat(service, employee, 'Any question');
    await writeFile(join(dir, 'other'), randomBytes(32));
    const original = process.env.PIN_CONTENT_KEK_FILE;
    process.env.PIN_CONTENT_KEK_FILE = join(dir, 'other');
    try {
      await assert.rejects(createServer(), /wrapped by KEK file:[0-9a-f]{12}, which this server does not hold/);
    } finally {
      process.env.PIN_CONTENT_KEK_FILE = original;
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
    await service.close();
  }
});

// @req M1-1
test('the event stream delivers decrypted deltas', async () => {
  const service = await TestService.start();
  try {
    const admin = await service.login('admin');
    const employee = await service.login('employee');
    await service.enableTestModel(admin);
    const marker = 'STREAM-' + randomBytes(6).toString('hex');
    const run = await chat(service, employee, `Stream ${marker}`);
    const address = service.app.server.address();
    const port = typeof address === 'object' && address ? address.port : 0;
    const response = await fetch(`http://127.0.0.1:${port}/api/v1/runs/${run.id}/events/stream`, {
      headers: { authorization: 'Bearer ' + employee },
      signal: AbortSignal.timeout(20000),
    });
    const text = await response.text();
    const delta = text.split('\n\n').find(block => block.includes('event: text_delta'))!;
    const event = JSON.parse(delta.match(/^data: (.*)$/m)![1]);
    assert.match(event.data.delta, new RegExp(marker));
    assert.match(event.payload, /"\$sealed":"v1"/, 'the hashed payload stays ciphertext');
    assert.ok(!event.payload.includes(marker));
  } finally {
    await service.close();
  }
});

// @req INV-13
test('legacy plaintext chat content is encrypted in place by the one-time job', async () => {
  const service = await TestService.start();
  try {
    const store = service.c.store;
    const marker = 'LEGACY-' + randomBytes(6).toString('hex');
    const content = store.content!;
    store.content = undefined;
    const legacy = {
      id: 'legacy-run',
      conversationId: 'legacy-conversation',
      actorId: 'x',
      workspace: 'demo',
      profile: 'ordinary',
      mode: 'chat',
      input: marker,
      output: marker,
      status: 'completed',
    };
    // Direct insert: the store refuses to write plaintext chat content once encryption is configured.
    await store.pool.query(`INSERT INTO records(id,kind,workspace,tenant,data) VALUES($1,'run','demo','demo-org',$2)`, [
      legacy.id,
      legacy,
    ]);
    await store.pool.query(`INSERT INTO records(id,kind,workspace,data) VALUES ('retry','idempotency','demo',$1)`, [
      {
        id: 'retry',
        workspace: 'demo',
        actorId: 'x',
        operation: 'POST /runs',
        fingerprint: 'synthetic',
        status: 'completed',
        result: legacy,
      },
    ]);
    store.content = content;
    assert.ok((await rawText(service)).includes(marker));
    assert.deepEqual(await encryptLegacyContent(store), { run: 1, idempotency: 1 });
    assert.equal((await store.get('idempotency', 'retry', demoScope))?.result.input, marker);
    assert.ok(!(await rawText(service)).includes(marker));
    assert.equal((await store.get('run', 'legacy-run', demoScope))!.input, marker);
    assert.deepEqual(await encryptLegacyContent(store), {}, 'the job is repeatable');
  } finally {
    await service.close();
  }
});

// @req INV-01 INV-13
test('workspaces keep separate keys: B cannot read or erase A, and erasing in A leaves B readable', async () => {
  const service = await TestService.start();
  try {
    const adminA = await service.login('admin');
    await service.enableTestModel(adminA);
    const betaPassword = randomBytes(12).toString('hex');
    const made = await service.request('POST', '/workspaces', adminA, {
      id: 'beta',
      name: 'Beta workspace',
      adminId: 'beta-admin',
      adminName: 'Beta Administrator',
      adminPassword: betaPassword,
      reason: 'Provision an isolated workspace for tests',
      password: service.password,
    });
    assert.equal(made.status, 200, JSON.stringify(made.body));
    const scopeB = await service.c.store.requireScope('beta');
    const user = service.c.auth.newHuman(
      { id: 'beta-employee', name: 'Beta Employee', role: 'employee', password: betaPassword },
      scopeB,
    );
    await service.c.store.put('user', user, scopeB);
    await service.enableTestModel(await service.login('beta-admin', betaPassword), betaPassword);
    const employeeA = await service.login('employee');
    const employeeB = await service.login('beta-employee', betaPassword);
    const markerA = 'ALPHA-' + randomBytes(4).toString('hex');
    const markerB = 'BETA-' + randomBytes(4).toString('hex');
    const runA = await chat(service, employeeA, `Question ${markerA}`);
    const runB = await chat(service, employeeB, `Question ${markerB}`);
    assert.ok(!(await rawText(service)).includes(markerA) && !(await rawText(service)).includes(markerB));
    const keys = (await service.c.store.pool.query('SELECT workspace FROM content_keys')).rows;
    assert.deepEqual([...new Set(keys.map((k: any) => k.workspace))].sort(), ['beta', 'demo']);

    assert.equal((await service.request('GET', `/runs/${runA.id}`, employeeB)).status, 404);
    assert.equal((await erase(service, employeeB, runA.conversationId, betaPassword)).status, 404);
    assert.equal((await erase(service, employeeA, runA.conversationId)).status, 200);
    const stillB = (await service.request('GET', `/runs/${runB.id}`, employeeB)).body.run;
    assert.equal(stillB.erased, undefined);
    assert.match(stillB.output, new RegExp(markerB));
    assert.ok(await chainIntact(service));
  } finally {
    await service.close();
  }
});

// @req INV-09 INV-13 M1-1
test('an unavailable conversation key does not prevent unrelated reads or chat continuation', async t => {
  const service = await TestService.start();
  t.after(() => service.close());
  const admin = await service.login('admin');
  const employee = await service.login('employee');
  const reviewer = await service.login('reviewer');
  await service.enableTestModel(admin);
  const own = await chat(service, employee, 'Synthetic first message');
  const unrelated = await chat(service, admin, 'Another synthetic conversation');
  const keys = service.c.store.contentKeys;
  const open = keys.open.bind(keys);
  t.mock.method(keys, 'open', async (...args: Parameters<typeof open>) => {
    if (args[0].cid === unrelated.conversationId) throw new Error('Unrelated content unavailable');
    return open(...args);
  });
  const list = await service.request('GET', '/conversations', employee);
  assert.equal(list.status, 200);
  assert.deepEqual(
    list.body.map((item: any) => item.id),
    [own.conversationId],
  );
  const detail = await service.request('GET', '/conversations/' + own.conversationId, employee);
  assert.equal(detail.status, 200);
  assert.deepEqual(
    detail.body.runs.map((run: any) => run.id),
    [own.id],
  );
  assert.equal((await service.request('GET', '/conversations/' + unrelated.conversationId, employee)).status, 404);
  assert.equal((await service.request('GET', '/reviews', reviewer)).status, 200);
  assert.deepEqual((await service.request('GET', '/agents/runs', employee)).body, []);
  const next = await chat(service, employee, 'Synthetic second message', own.conversationId);
  assert.equal(next.conversationId, own.conversationId);
});

// @req INV-13
test('legacy sealing keeps newer writes to another record on the same page', async t => {
  const service = await TestService.start();
  t.after(() => service.close());
  const store = service.c.store;
  await store.pool.query(`INSERT INTO records (id,kind,workspace,data)
    SELECT 'legacy-'||n,'conversation','demo',jsonb_build_object('id','legacy-'||n,'title','Old title','createdAt','2026-01-01T00:00:00.000Z','workspace','demo','actorId','employee')
      FROM generate_series(1,270) n`);
  const put = store.put.bind(store);
  let other = 'legacy-10';
  t.mock.method(
    store,
    'put',
    async (...args: Parameters<typeof put>) => {
      if (args[1].id === other) other = 'legacy-11';
      await store.pool.query(
        `UPDATE records SET data=data||'{"title":"Updated title"}' WHERE workspace='demo' AND id=$1`,
        [other],
      );
      return put(...args);
    },
    { times: 1 },
  );
  assert.deepEqual(await encryptLegacyContent(store), { conversation: 270 });
  assert.equal((await store.get('conversation', other, demoScope))?.title, 'Updated title');
  assert.deepEqual(await encryptLegacyContent(store), {});
});

// @req INV-13
test('legacy sealing refuses to report success without a usable conversation key', async t => {
  const service = await TestService.start();
  t.after(() => service.close());
  const store = service.c.store;
  await store.pool.query(`INSERT INTO records (id,kind,workspace,data) VALUES ('missing-key','run','demo',
    '{"id":"missing-key","conversationId":"","profile":"ordinary","output":"Synthetic text"}')`);
  await assert.rejects(encryptLegacyContent(store), /valid conversation id/);
});
