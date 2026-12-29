import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { TestService } from './harness.ts';
import { createServer } from '../apps/server/src/index.ts';
import { demoScope } from '../apps/server/src/store.ts';
import { ContentCrypto, type Sealed } from '@pin/content-crypto';
import { KekRotation } from '@pin/content-crypto/rotation';
import { FileKeyProvider, KeyRing, loadKeyRing, type KeyProvider } from '@pin/content-crypto/keys';

const run = promisify(execFile);
const ROTATION_EVENTS = ['content.kek.rotation-started', 'content.kek.rotation-finished'];

/** Stands in for a crash: the wrap after `allowed` successful ones throws, mid-transaction. */
class CrashingProvider implements KeyProvider {
  readonly id: string;
  constructor(
    private inner: KeyProvider,
    private allowed: number,
  ) {
    this.id = inner.id;
  }
  async wrap(dek: Buffer, context: string) {
    if (this.allowed-- <= 0) throw new Error('simulated crash');
    return this.inner.wrap(dek, context);
  }
  unwrap(wrapped: Buffer, context: string) {
    return this.inner.unwrap(wrapped, context);
  }
}

async function setup(service: TestService, conversations: number) {
  const oldKek = readFileSync(process.env.PIN_CONTENT_KEK_FILE!);
  const newKek = randomBytes(32);
  const newFile = join(dirname(process.env.PIN_CONTENT_KEK_FILE!), 'content-kek-next');
  await writeFile(newFile, newKek, { mode: 0o600 });
  const sealed = new Map<string, Sealed>();
  for (let i = 0; i < conversations; i++) {
    const cid = `conv-${String(i).padStart(3, '0')}`;
    sealed.set(cid, await service.c.store.content!.seal({ text: `synthetic ${i}` }, demoScope, cid));
  }
  const oldProvider = new FileKeyProvider(oldKek);
  const newProvider = new FileKeyProvider(newKek);
  return { oldKek, newKek, newFile, sealed, oldProvider, newProvider, both: new KeyRing(newProvider, [oldProvider]) };
}

const keyRows = async (service: TestService) =>
  (
    await service.c.store.pool.query(
      'SELECT conversation_id,kek_id,wrapped_dek,destroyed_at FROM content_keys ORDER BY conversation_id',
    )
  ).rows;

const eventsOf = async (service: TestService, prefix = 'content.kek.') =>
  (
    await service.c.store.pool.query(`SELECT type,payload_text FROM events WHERE type LIKE $1 ORDER BY seq`, [
      prefix + '%',
    ])
  ).rows;

async function readsAll(crypto: ContentCrypto, sealed: Map<string, Sealed>, skip = new Set<string>()) {
  for (const [cid, value] of sealed) {
    const opened = await crypto.open(value, 'demo');
    if (skip.has(cid)) assert.equal(opened.erased, true, `${cid} stays erased`);
    else assert.deepEqual(opened, { erased: false, value: { text: `synthetic ${Number(cid.slice(5))}` } });
  }
}

// @req FR-14
test('rotation survives a crash mid-batch, resumes, and leaves no live key under the old KEK', async () => {
  const service = await TestService.start();
  try {
    const keys = await setup(service, 23);
    await service.c.store.contentKeys.destroy(demoScope, 'conv-004', 'user-requested');
    const before = await keyRows(service);

    const crashing = new KeyRing(new CrashingProvider(keys.newProvider, 7), [keys.oldProvider]);
    await assert.rejects(new KekRotation(service.c.store, crashing, 5).rotate(), /simulated crash/);
    const partial = await keyRows(service);
    assert.equal(partial.filter(r => r.kek_id === keys.newProvider.id).length, 5, 'only the committed batch moved');
    assert.deepEqual(
      (await eventsOf(service)).map(e => e.type),
      ['content.kek.rotation-started'],
      'the interruption is visible: started without finished',
    );

    // During rotation a server holding both KEKs reads keys on either side.
    await readsAll(new ContentCrypto(service.c.store.pool, keys.both), keys.sealed, new Set(['conv-004']));
    const retiring = new KekRotation(service.c.store, keys.both);
    assert.deepEqual(await retiring.verifyRetirement(keys.oldProvider.id), {
      kekId: keys.oldProvider.id,
      liveReferences: 17,
      retirable: false,
    });
    process.env.PIN_CONTENT_KEK_FILE = keys.newFile;
    await assert.rejects(createServer(), /does not hold/, 'a server without the old KEK refuses to start mid-rotation');

    const resumed = await new KekRotation(service.c.store, keys.both, 5).rotate();
    assert.deepEqual(resumed.workspaces, [{ workspace: 'demo', rewrapped: 17, remaining: 0 }]);
    assert.deepEqual(await retiring.references(), { [keys.newProvider.id]: 22 });
    const after = await keyRows(service);
    for (const [i, row] of after.entries()) {
      if (row.destroyed_at) continue;
      assert.notDeepEqual(row.wrapped_dek, before[i].wrapped_dek);
    }

    // The old KEK is gone from the ring: everything still opens, and the startup check passes.
    const newOnly = new ContentCrypto(service.c.store.pool, new KeyRing(keys.newProvider));
    await newOnly.verify();
    await readsAll(newOnly, keys.sealed, new Set(['conv-004']));
    assert.equal((await retiring.verifyRetirement(keys.oldProvider.id)).retirable, true);
    await assert.rejects(retiring.verifyRetirement(keys.newProvider.id), /active KEK cannot be retired/);

    const again = await new KekRotation(service.c.store, keys.both).rotate();
    assert.deepEqual(again.workspaces, [], 'a rerun has nothing to do and writes no events');
    assert.deepEqual(
      (await eventsOf(service)).map(e => e.type),
      [...ROTATION_EVENTS.slice(0, 1), ...ROTATION_EVENTS, 'content.kek.retirement-verified'],
    );
  } finally {
    await service.close();
  }
});

// @req FR-14 INV-13
test('shredded keys stay shredded through rotation and cannot be rewrapped', async () => {
  const service = await TestService.start();
  try {
    const keys = await setup(service, 4);
    await service.c.store.contentKeys.destroy(demoScope, 'conv-001', 'retention-expired');
    await new KekRotation(service.c.store, keys.both).rotate();
    const shredded = (await keyRows(service)).find(r => r.conversation_id === 'conv-001');
    assert.ok(shredded.destroyed_at);
    assert.equal(shredded.kek_id, keys.oldProvider.id, 'a destroyed key keeps the id it had');
    assert.ok(shredded.wrapped_dek.every((b: number) => b === 0));
    await readsAll(new ContentCrypto(service.c.store.pool, keys.both), keys.sealed, new Set(['conv-001']));
    // Destroyed rows hold no usable material: they never block retirement.
    assert.equal(
      (await new KekRotation(service.c.store, keys.both).verifyRetirement(keys.oldProvider.id)).retirable,
      true,
    );

    const pool = service.c.store.pool;
    const rewrap = await keys.newProvider.wrap(randomBytes(32), 'x');
    await assert.rejects(
      pool.query(`UPDATE content_keys SET wrapped_dek=$1,kek_id=$2 WHERE conversation_id='conv-001'`, [
        rewrap,
        'file:x',
      ]),
      /destroyed content key cannot change/,
    );
    await assert.rejects(
      pool.query(`UPDATE content_keys SET kek_id='file:other' WHERE conversation_id='conv-002'`),
      /changes only by destruction or by a rewrap/,
    );
    await assert.rejects(
      pool.query(`UPDATE content_keys SET wrapped_dek=$1 WHERE conversation_id='conv-002'`, [rewrap]),
      /changes only by destruction or by a rewrap/,
    );
  } finally {
    await service.close();
  }
});

// @req FR-14
test('a wrong or missing previous KEK fails closed and changes nothing', async () => {
  const service = await TestService.start();
  try {
    const keys = await setup(service, 3);
    const before = await keyRows(service);
    const missing = new KeyRing(keys.newProvider);
    await assert.rejects(new KekRotation(service.c.store, missing).rotate(), /does not hold/);
    // A KEK claiming the old id with different bytes cannot open the wrapped keys.
    const impostor = Object.assign(new FileKeyProvider(randomBytes(32)), { id: keys.oldProvider.id });
    await assert.rejects(
      new KekRotation(service.c.store, new KeyRing(keys.newProvider, [impostor])).rotate(),
      /does not match this database/,
    );
    await assert.rejects(new ContentCrypto(service.c.store.pool, missing).verify(), /does not hold/);
    assert.deepEqual(await keyRows(service), before);
    assert.throws(() => new KeyRing(keys.oldProvider, [keys.oldProvider]), /configured twice/);
  } finally {
    await service.close();
  }
});

// @req FR-14 INV-08
test('Trail events of a rotation carry KEK ids and counts, never key material', async () => {
  const service = await TestService.start();
  try {
    const keys = await setup(service, 6);
    const wrappedBefore = (await keyRows(service)).map(r => r.wrapped_dek as Buffer);
    await new KekRotation(service.c.store, keys.both, 4).rotate();
    await new KekRotation(service.c.store, keys.both).verifyRetirement(keys.oldProvider.id);
    const wrappedAfter = (await keyRows(service)).map(r => r.wrapped_dek as Buffer);
    const events = await eventsOf(service);
    assert.equal(events.length, 3);
    const text = events.map(e => e.payload_text).join('\n');
    for (const secret of [keys.oldKek, keys.newKek, ...wrappedBefore, ...wrappedAfter])
      for (const encoding of ['hex', 'base64', 'base64url'] as const)
        assert.ok(!text.includes(secret.toString(encoding)), 'no key or wrapped key in the Trail');
    const finished = JSON.parse(events[1].payload_text).data;
    assert.deepEqual(Object.keys(finished).sort(), ['remaining', 'rewrapped', 'rotationId', 'toKekId']);
    assert.equal(finished.rewrapped, 6);
    const admin = await service.login('admin');
    const trail = (await service.request('GET', '/trail', admin)).body;
    assert.ok(
      trail.some((e: any) => e.type === 'content.kek.rotation-finished' && e.data.toKekId === keys.newProvider.id),
    );
  } finally {
    await service.close();
  }
});

// @req FR-14
test('the rotate-kek job reports, rotates and verifies retirement from the command line', async () => {
  const service = await TestService.start();
  try {
    const keys = await setup(service, 3);
    const oldFile = process.env.PIN_CONTENT_KEK_FILE!;
    const job = (args: string[], env: Record<string, string>) =>
      run(process.execPath, ['--import', 'tsx', 'scripts/rotate-kek.ts', ...args], {
        env: { ...process.env, ...env },
      }).then(
        r => ({ code: 0, out: r.stdout + r.stderr }),
        (e: any) => ({ code: e.code as number, out: String(e.stdout) + String(e.stderr) }),
      );
    const rotateEnv = { PIN_CONTENT_KEK_FILE: keys.newFile, PIN_CONTENT_KEK_PREVIOUS_FILES: oldFile };

    const status = await job(['--status'], rotateEnv);
    assert.equal(status.code, 2, status.out);
    assert.match(status.out, new RegExp(`"${keys.oldProvider.id}":3`));
    assert.equal((await job(['--verify-retired', keys.oldProvider.id], rotateEnv)).code, 2);
    const rotated = await job(['--batch', '2'], rotateEnv);
    assert.equal(rotated.code, 0, rotated.out);
    assert.match(rotated.out, /"rewrapped":3,"remaining":0/);
    const retired = await job(['--verify-retired', keys.oldProvider.id], { PIN_CONTENT_KEK_FILE: keys.newFile });
    assert.equal(retired.code, 0, retired.out);
    assert.equal((await job(['--bogus'], rotateEnv)).code, 1);
    for (const out of [status.out, rotated.out, retired.out])
      assert.ok(!out.includes(keys.newKek.toString('hex')) && !out.includes(keys.oldKek.toString('hex')));
    assert.equal((await loadKeyRing(rotateEnv)).activeId, keys.newProvider.id);
  } finally {
    await service.close();
  }
});

// @req INV-13 FR-32
test('a late key preload cannot restore access after erasure', async t => {
  const service = await TestService.start();
  t.after(() => service.close());
  const { oldProvider, sealed } = await setup(service, 1);
  const store = service.c.store;
  const keys = new ContentCrypto(store.pool, new KeyRing(oldProvider), { trail: store });
  const unwrap = oldProvider.unwrap.bind(oldProvider);
  oldProvider.unwrap = async (...args) => {
    // The erasure commits while a remote key provider still holds the old response.
    assert.equal((await keys.destroy(demoScope, 'conv-000', 'user-requested')).erased, true);
    return unwrap(...args);
  };
  await keys.preload('demo', ['conv-000']);
  assert.deepEqual(await keys.open(sealed.get('conv-000')!, 'demo'), { erased: true });
});

// @req INV-13 FR-32
test('a read before an erasure commits cannot keep the key after commit', async t => {
  const service = await TestService.start();
  t.after(() => service.close());
  const { sealed } = await setup(service, 1);
  const store = service.c.store;
  const keys = store.contentKeys;
  await store.transaction(async client => {
    await keys.destroy(demoScope, 'conv-000', 'retention-expired', { client });
    await keys.preload('demo', ['conv-000']);
  });
  assert.deepEqual(await keys.open(sealed.get('conv-000')!, 'demo'), { erased: true });
});
