import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { TestService } from './harness.ts';
import { ExtractWorkerProcess } from '../deploy/local-extract.ts';
import { docxBomb } from './docx-bomb.ts';
import { syntheticPdf } from './pdf-fixture.ts';
import { fixtureDocx } from '../apps/server/src/documents.ts';

// Hostile and broken uploads end in a controlled refusal from the server; neither the server nor the worker falls
// over, and the server never parses the document itself when the worker is missing or misbehaves.
let worker = await ExtractWorkerProcess.start();
const service = await TestService.start();
await service.enableTestModel(await service.login('admin'));
after(async () => {
  await service.close();
  await worker.close();
});

async function newRun() {
  const employee = await service.login('employee');
  const run = (
    await service.request('POST', '/runs', employee, {
      mode: 'documents',
      model: 'test',
      preset: 'completeness',
      input: 'Malformed documents',
    })
  ).body;
  return (name: string, bytes: Buffer) =>
    service.request('POST', `/runs/${run.id}/sources`, employee, { name, rawBase64: bytes.toString('base64') });
}

/** A fresh worker on a new port and token, handed to the running server. */
async function restart(env: Record<string, string> = {}) {
  const started = await ExtractWorkerProcess.start(env);
  Object.assign(service.c.config.extraction.worker, started.settings);
  return started;
}

const message = (reply: { body: any }) => String(reply.body.message ?? reply.body.error);

async function stillServing(upload: Awaited<ReturnType<typeof newRun>>) {
  assert.equal((await service.app.inject({ method: 'GET', url: '/health' })).statusCode, 200);
  assert.equal((await fetch(`${worker.url}/health`)).status, 200);
  const good = await upload('ok.pdf', syntheticPdf());
  assert.equal(good.status, 200, JSON.stringify(good.body));
  assert.match(good.body.text, /Purpose/);
}

// @req INV-10 FR-16
test('a truncated PDF and a non-PDF named .pdf are refused with a controlled error; both services keep serving', async () => {
  const upload = await newRun();
  const pdf = syntheticPdf();
  const truncated = await upload('truncated.pdf', pdf.subarray(0, Math.floor(pdf.length / 3)));
  assert.equal(truncated.status, 422, JSON.stringify(truncated.body));
  assert.match(message(truncated), /could not be read/);
  const disguised = await upload('disguised.pdf', await fixtureDocx('Not a PDF'));
  assert.equal(disguised.status, 415);
  await stillServing(upload);
});

// @req INV-10 FR-16
test('zip-bomb DOCX within the upload limit is refused at the inflation cap, also when its headers lie about the size', async () => {
  const upload = await newRun();
  for (const lie of [false, true]) {
    const bomb = await docxBomb(200, lie);
    assert.ok(bomb.length < 1024 * 1024, 'the bomb is a small upload');
    const refused = await upload('bomb.docx', bomb);
    assert.equal(refused.status, 413, JSON.stringify(refused.body));
    assert.match(message(refused), /size limits/);
  }
  // Inflates within the limit but yields more text than a source may hold: refused, not truncated.
  const verbose = await upload('verbose.docx', await docxBomb(40));
  assert.equal(verbose.status, 400);
  assert.match(message(verbose), /extraction too large/);
  await stillServing(upload);
});

// @req INV-10 FR-16
test('the parse thread limits: a heap overrun and a timeout end the thread, not the worker', async () => {
  const upload = await newRun();
  await worker.close();
  worker = await restart({ PIN_EXTRACT_HEAP_MB: '32' });
  const starved = await upload('heavy.docx', await fixtureDocx('Needs more heap than allowed'));
  assert.equal(starved.status, 422);
  assert.match(message(starved), /more memory/);
  await worker.close();
  worker = await restart({ PIN_EXTRACT_PARSE_TIMEOUT_MS: '1' });
  const slow = await upload('slow.pdf', syntheticPdf());
  assert.equal(slow.status, 504);
  assert.equal((await fetch(`${worker.url}/health`)).status, 200);
  await worker.close();
  worker = await restart();
  await stillServing(upload);
});

// @req INV-10 FR-16
test('no worker configured: PDF and DOCX are refused, never parsed in the server; text still works', async () => {
  const upload = await newRun();
  const settings = service.c.config.extraction.worker;
  const saved = settings.url;
  settings.url = undefined;
  try {
    for (const [name, bytes] of [
      ['a.pdf', syntheticPdf()],
      ['a.docx', await fixtureDocx('Purpose')],
    ] as const) {
      const refused = await upload(name, bytes);
      assert.equal(refused.status, 503);
      assert.match(message(refused), /PIN_EXTRACT_URL/);
    }
    assert.equal((await upload('a.md', Buffer.from('Purpose: plain text'))).status, 200);
  } finally {
    settings.url = saved;
  }
});

// @req INV-10 FR-16
test('a misbehaving worker is untrusted: extra fields, a claimed OCR engine, oversized or non-JSON answers are 502', async () => {
  const upload = await newRun();
  const valid = {
    text: 'Purpose',
    extraction: 'pdf-parse@2.4.5/text',
    segments: [{ page: 1, section: null, text: 'Purpose' }],
    info: {
      engine: 'pdf-parse',
      version: '2.4.5',
      ocrUsed: false,
      language: null,
      confidence: null,
      lowConfidence: false,
      pages: 1,
    },
  };
  const answers: [string, string, string][] = [
    ['application/json', JSON.stringify({ ...valid, authority: 'admin' }), 'invalid answer'],
    [
      'application/json',
      JSON.stringify({ ...valid, info: { ...valid.info, engine: 'docling-serve' } }),
      'invalid answer',
    ],
    ['application/json', JSON.stringify({ ...valid, text: 'x'.repeat(5 * 1024 * 1024) }), 'too large'],
    ['text/html', '<script>alert(1)</script>', 'unexpected type'],
    ['application/json', JSON.stringify({ error: 'something the worker made up' }), 'failed'],
  ];
  const settings = service.c.config.extraction.worker;
  const saved = settings.url;
  let index = 0;
  const fake: Server = createServer((req, res) => {
    req.resume();
    const [type, body] = answers[index];
    res.writeHead(body.includes('made up') ? 500 : 200, { 'content-type': type }).end(body);
  });
  await new Promise<void>(resolve => fake.listen(0, '127.0.0.1', resolve));
  settings.url = `http://127.0.0.1:${(fake.address() as AddressInfo).port}`;
  try {
    for (; index < answers.length; index++) {
      const reply = await upload('a.pdf', syntheticPdf());
      assert.equal(reply.status, 502, answers[index][2]);
      assert.match(message(reply), new RegExp(answers[index][2]));
    }
  } finally {
    settings.url = saved;
    fake.close();
  }
});
