import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ContentCrypto } from '../index.ts';
import { FileKeyProvider, KeyRing, fileKekId, keyContext } from '../keys.ts';

// Stored data was written in these formats. A change to the sealed layout, the key contexts or the KEK fingerprint
// makes every existing database unreadable, so these vectors were recorded from the shipped code and must never change.
const kek = Buffer.alloc(32, 7);
const dek = Buffer.alloc(32, 9);
const wrapped = Buffer.from(
  'pZxkl4l5M1IvoHsuS6LY9UaN9t+3+inlmxDvNziG2qQnkB11P0UYr4MtInqDKXmov/7HJYjiN+/fkiy/',
  'base64',
);
const sealed = {
  $sealed: 'v1' as const,
  cid: 'conv-golden',
  ct: '0v539Fwy0G6+ADZhECjaPMxENPG2g/dhNUyNKpUC9GvT+8KvlKJhpsvMscr+TVSkeXnGkp/KH2QgL0HG4/qQIVwBZ59h',
  digest: '4b531de4ff172ed40188485f7361dc42e9ab6f4e6921b37eeb22e37bbe189fb9',
};

// The key row a database would hold for the golden conversation, without a database.
function keyStore(provider: FileKeyProvider) {
  const row = { wrapped_dek: wrapped, kek_id: provider.id, destroyed_at: null };
  return { query: async () => ({ rows: [row], rowCount: 1 }) } as any;
}

// @req INV-08 INV-13
test('the file KEK fingerprint matches deploy/escrow-kek.sh: file: + 12 hex of sha256("pin-kek-id" || key)', () => {
  assert.equal(fileKekId(kek), 'file:2786ac3a9ad8');
  assert.equal(new FileKeyProvider(kek).id, 'file:2786ac3a9ad8');
});

// @req INV-08 INV-13
test('a data key wrapped by the shipped code unwraps under the same key context, and under no other', async () => {
  const provider = new FileKeyProvider(kek);
  assert.deepEqual(await provider.unwrap(wrapped, keyContext('demo', 'conv-golden')), dek);
  await assert.rejects(provider.unwrap(wrapped, keyContext('demo', 'conv-other')));
});

// @req INV-08 INV-13
test('content sealed by the shipped code opens to its value, and its digest covers the ciphertext', async () => {
  const provider = new FileKeyProvider(kek);
  const crypto = new ContentCrypto(keyStore(provider), new KeyRing(provider));
  assert.deepEqual(await crypto.open(sealed, 'demo'), {
    erased: false,
    value: { text: 'Synthetic golden content', n: 1 },
  });
  // Read as another workspace's content, its data key does not even unwrap: the key context binds the workspace.
  await assert.rejects(
    new ContentCrypto(keyStore(provider), new KeyRing(provider)).open(sealed, 'other'),
    /does not match/,
  );
});

// @req INV-08 INV-13
test('freshly sealed content keeps the v1 layout and opens again', async () => {
  const provider = new FileKeyProvider(kek);
  const crypto = new ContentCrypto(keyStore(provider), new KeyRing(provider));
  const fresh = await crypto.seal('Synthetic text', { workspace: 'demo', tenant: 'demo-org' }, 'conv-golden');
  assert.equal(fresh.$sealed, 'v1');
  assert.equal(Buffer.from(fresh.ct, 'base64').length, 12 + Buffer.byteLength(JSON.stringify('Synthetic text')) + 16);
  assert.deepEqual(await crypto.open(fresh, 'demo'), { erased: false, value: 'Synthetic text' });
});

// @req INV-08 INV-13
test('simultaneous cold reads and writes keep their own usable key across cache replacement', async () => {
  const provider = new FileKeyProvider(kek);
  const reader = () => new ContentCrypto(keyStore(provider), new KeyRing(provider));
  const service = reader();
  const scope = { workspace: 'demo', tenant: 'demo-org' };
  const writes = await Promise.all(['first', 'second'].map(text => service.seal(text, scope, sealed.cid)));
  const values = await Promise.all(writes.map(item => reader().open(item, scope.workspace)));
  assert.deepEqual(values, [
    { erased: false, value: 'first' },
    { erased: false, value: 'second' },
  ]);
  const restarted = reader();
  const concurrent = await Promise.all(writes.map(item => restarted.open(item, scope.workspace)));
  assert.deepEqual(concurrent, values);
});
