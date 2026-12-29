// Regression tests for the input-handling findings of the 16 November 2026 review.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { deflateRawSync } from 'node:zlib';
import JSZip from 'jszip';
import { checkZipDirectory } from '../apps/extract/src/zip-guard.ts';
import { limitsFromEnv } from '../apps/extract/src/config.ts';
import { Refusal } from '../apps/extract/src/types.ts';
import { createServer, type RequestListener } from 'node:http';
import type { AddressInfo } from 'node:net';
import { ExtractionClient, segmentsOf } from '../apps/server/src/extraction-client.ts';
import { PandocClient } from '../apps/server/src/pandoc-client.ts';
import { verifyBundle } from '../apps/server/src/documents.ts';
import { digest } from '../apps/server/src/store.ts';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { configurationFor } from '../apps/server/src/oidc-client.ts';
import { loadConfig } from '../apps/server/src/config.ts';
import type { Provider } from '../apps/server/src/oidc-providers.ts';

type Entry = { name: string; data: Buffer; size: number; method: number };

const limits = { ...limitsFromEnv({}), maxInflatedBytes: 1024 * 1024 };
/** Sidecar settings as a server started with `env` would hold them. */
const extraction = (env: Record<string, string> = {}) => loadConfig(env).extraction;
const stored = (name: string, text: string): Entry => {
  const data = Buffer.from(text);
  return { name, data, size: data.length, method: 0 };
};
// 8 MiB of one letter: about 8 KiB deflated, eight times the inflation limit used here.
const bomb: Entry = {
  name: 'word/document.xml',
  data: deflateRawSync(Buffer.alloc(8 * 1024 * 1024, 'A')),
  size: 1000,
  method: 8,
};

/** Local records and central directory for `entries`, with offsets relative to the start of the returned bytes. */
function records(entries: Entry[]) {
  const locals: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const e of entries) {
    const name = Buffer.from(e.name);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(e.method, 8);
    local.writeUInt32LE(e.data.length, 18);
    local.writeUInt32LE(e.size, 22);
    local.writeUInt16LE(name.length, 26);
    const dir = Buffer.alloc(46);
    dir.writeUInt32LE(0x02014b50, 0);
    dir.writeUInt16LE(e.method, 10);
    dir.writeUInt32LE(e.data.length, 20);
    dir.writeUInt32LE(e.size, 24);
    dir.writeUInt16LE(name.length, 28);
    dir.writeUInt32LE(offset, 42);
    locals.push(local, name, e.data);
    central.push(dir, name);
    offset += 30 + name.length + e.data.length;
  }
  return { files: Buffer.concat(locals), directory: Buffer.concat(central) };
}

function endRecord(count: number, directorySize: number, directoryOffset: number) {
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(count, 8);
  end.writeUInt16LE(count, 10);
  end.writeUInt32LE(directorySize, 12);
  end.writeUInt32LE(directoryOffset, 16);
  return end;
}

const refusal = (raw: Buffer) => {
  try {
    checkZipDirectory(raw, limits);
    return null;
  } catch (error) {
    assert.ok(error instanceof Refusal, String(error));
    return error.code;
  }
};

/** What mammoth's zip reader (JSZip) would open, whatever the guard looked at. */
const jszipNames = async (raw: Buffer) => Object.keys((await JSZip.loadAsync(raw)).files);

// @req INV-10 FR-16
test('zip guard: a directory entry beyond the declared count is refused, since the DOCX reader would still open it', async () => {
  const { files, directory } = records([stored('a.txt', 'harmless'), bomb]);
  // The end record declares one entry; JSZip reads directory entries until their signature stops.
  const raw = Buffer.concat([files, directory, endRecord(1, directory.length, files.length)]);
  assert.deepEqual(await jszipNames(raw), ['a.txt', 'word/document.xml']);
  assert.equal(refusal(raw), 'unreadable');
  // The same archive with an honest count is caught by the inflation cap, as before.
  assert.equal(refusal(Buffer.concat([files, directory, endRecord(2, directory.length, files.length)])), 'too_large');
});

// @req INV-10 FR-16
test('zip guard: a directory that does not end at the end record is refused, since the DOCX reader re-bases every offset', async () => {
  const decoy = records([stored('word/document.xml', 'small and harmless')]);
  const real = records([bomb]);
  // The end record names the real directory's offset as if the archive began at byte 0, but a prefix precedes it.
  // The guard reads the decoy directory planted at that offset inside the prefix; JSZip shifts every offset by the
  // length of the prefix and reads the real one.
  const gap = Buffer.alloc(real.files.length - decoy.files.length);
  const prefix = Buffer.concat([decoy.files, gap, decoy.directory]);
  const end = endRecord(1, real.directory.length, real.files.length);
  const raw = Buffer.concat([prefix, real.files, real.directory, end]);
  const opened = await JSZip.loadAsync(raw);
  assert.equal(
    (opened.file('word/document.xml') as any)._data.compressedSize,
    bomb.data.length,
    'JSZip opens the bomb',
  );
  assert.equal(refusal(raw), 'unreadable');
});

// @req INV-10 FR-16
test('zip guard: every end-record field that sends the DOCX reader to a ZIP64 directory is refused', async () => {
  const { files, directory } = records([stored('word/document.xml', 'small and harmless')]);
  const honest = Buffer.concat([files, directory, endRecord(1, directory.length, files.length)]);
  assert.equal(refusal(honest), null);
  for (const [field, width] of [
    [4, 2],
    [6, 2],
    [8, 2],
    [12, 4],
  ]) {
    const raw = Buffer.from(honest);
    const at = raw.length - 22 + field;
    if (width === 2) raw.writeUInt16LE(0xffff, at);
    else raw.writeUInt32LE(0xffffffff, at);
    await assert.rejects(JSZip.loadAsync(raw), /ZIP64/, `JSZip takes the ZIP64 path for the field at ${field}`);
    assert.equal(refusal(raw), 'unsupported_type', `field at ${field}`);
  }
});

/** A local HTTP server for one test; returns its base URL and a close function. */
async function serve(handler: RequestListener) {
  const server = createServer(handler);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { url, close: () => void (server.closeAllConnections(), server.close()) };
}

// @req INV-10 FR-16
test('docling answer: a node referenced from many parents is read once, and a page that is not a number is dropped', () => {
  // Twelve levels, each naming the next level eight times: 8^12 visits if every reference were followed.
  const groups = Array.from({ length: 12 }, (_, level) => ({
    children: Array.from({ length: 8 }, () => ({ $ref: level < 11 ? `#/groups/${level + 1}` : '#/texts/0' })),
  }));
  const texts = [
    { text: 'Only once', prov: [{ page_no: '1&sha256=forged' }] },
    { text: 'Second page', prov: [{ page_no: 2 }] },
  ];
  const doc = { body: { children: [{ $ref: '#/groups/0' }, { $ref: '#/texts/1' }] }, groups, texts };
  assert.deepEqual(segmentsOf(doc), [
    { page: null, section: null, text: 'Only once' },
    { page: 2, section: null, text: 'Second page' },
  ]);
});

// @req INV-10 INV-12
test('the pandoc and OCR sidecars cannot forward a document to another host by redirect', async () => {
  let forwarded = 0;
  const target = await serve((_req, res) => {
    forwarded++;
    res.end(JSON.stringify({ output: 'forwarded' }));
  });
  const sidecar = await serve((req, res) => {
    req.resume();
    res.writeHead(307, { location: target.url + req.url }).end();
  });
  try {
    await assert.rejects(
      new PandocClient(sidecar.url, extraction()).docx(Buffer.from('synthetic')),
      /Pandoc service unavailable/,
    );
    await assert.rejects(
      new ExtractionClient(sidecar.url, extraction()).convert(Buffer.from('synthetic'), { ocr: false }),
      /Extraction service unavailable/,
    );
    assert.equal(forwarded, 0);
  } finally {
    sidecar.close();
    target.close();
  }
});

// @req INV-10 FR-16
test('a pandoc answer over the response limit is refused while it streams, and an oversized version is not kept', async () => {
  let mode = 'endless';
  const sidecar = await serve((req, res) => {
    req.resume();
    if (req.url === '/version') return void res.end('9'.repeat(5000));
    if (mode === 'ok') return void res.end(JSON.stringify({ output: 'Plain text' }));
    // No Content-Length and no end: only a reader that counts while reading can refuse this.
    const more = () => {
      while (!res.destroyed && res.write('x'.repeat(64 * 1024)));
      if (!res.destroyed) res.once('drain', more);
    };
    more();
  });
  const settings = extraction({
    PIN_EXTRACTION_MAX_RESPONSE_BYTES: String(256 * 1024),
    PIN_EXTRACTION_TIMEOUT_MS: '5000',
  });
  try {
    const client = new PandocClient(sidecar.url, settings);
    await assert.rejects(client.docx(Buffer.from('synthetic')), /Pandoc service answer too large/);
    mode = 'ok';
    const extracted = await client.docx(Buffer.from('synthetic'));
    assert.equal(extracted.text, 'Plain text');
    assert.equal(extracted.info.version, 'unknown');
  } finally {
    sidecar.close();
  }
});

// POST /evidence/verify takes a 15 MiB bundle and checks it before it looks at the run. Matching every manifest
// entry against every content by scanning took 5 s for 40 000 entries (1.7 MiB) and grew with the square.
// @req INV-07 INV-10
test('evidence verification matches contents in one pass and reports a content without bytes instead of failing', () => {
  const count = 40_000;
  const hostile = {
    manifest: { contents: Array.from({ length: count }, (_, i) => ({ id: `m${i}`, digest: '' })) },
    contents: Array.from({ length: count }, (_, i) => ({ id: `c${i}` })),
    manifestDigest: 'x',
  };
  const started = performance.now();
  const refused = verifyBundle(hostile);
  const elapsed = performance.now() - started;
  assert.equal(refused.valid, false);
  assert.equal(refused.issues.filter(issue => issue.startsWith('Missing content')).length, count);
  assert.ok(elapsed < 1500, `verification took ${elapsed.toFixed(0)} ms`);

  const raw = Buffer.from('retained bytes');
  const entry = { id: 'a', digest: digest(raw) };
  const issues = (contents: unknown[]) =>
    verifyBundle({ manifest: { contents: [entry] }, contents, manifestDigest: 'x' }).issues.filter(i =>
      /content/.test(i),
    );
  assert.deepEqual(issues([{ id: 'a', rawBase64: raw.toString('base64') }]), []);
  assert.deepEqual(issues([{ id: 'a', rawBase64: Buffer.from('other').toString('base64') }]), ['Altered content: a']);
  // The first content with the id is the one checked, as before.
  assert.deepEqual(
    issues([
      { id: 'a', rawBase64: 'AAAA' },
      { id: 'a', rawBase64: raw.toString('base64') },
    ]),
    ['Altered content: a'],
  );
  assert.deepEqual(issues([{ id: 'a' }]), ['Altered content: a']);
  assert.deepEqual(issues([null, { id: 'b' }]), ['Missing content: a']);
});

// A client secret filed under private_key_jwt is not JSON. JSON.parse's message quotes the start of its input, and an
// error without a status is answered as 500 and logged with its message.
// @req INV-08
test('a secret file that is not the expected JSON is refused without quoting the secret', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pin-review-'));
  const secret = 'Zq7-synthetic-client-secret-value';
  await writeFile(join(dir, 'secret'), secret, { mode: 0o600 });
  const server = loadConfig({
    PIN_CREDENTIAL_FILE_REVIEW_OIDC: join(dir, 'secret'),
    PIN_CREDENTIAL_HOSTS_REVIEW_OIDC: 'idp.example',
  });
  const provider = { id: 'review', version: 1, clientId: 'pin', credentialRef: 'review-oidc' } as Provider;
  try {
    await assert.rejects(
      configurationFor('w', { ...provider, authMethod: 'private_key_jwt' }, 'https://idp.example', server),
      (error: Error & { statusCode?: number }) => {
        assert.equal(error.statusCode, 503);
        assert.equal(error.message, 'Private key credential is invalid');
        assert.ok(!`${error.message}${error.stack}`.includes(secret.slice(0, 4)));
        return true;
      },
    );
  } finally {
    await rm(dir, { recursive: true });
  }
});
