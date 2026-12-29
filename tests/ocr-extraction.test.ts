import { loadConfig } from '../apps/server/src/config.ts';
import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { TestService } from './harness.ts';
import { ExtractWorkerProcess } from '../deploy/local-extract.ts';
import { syntheticPdf } from './pdf-fixture.ts';
import { scannedPdf } from './scanned-pdf-fixture.ts';
import { needsOcr } from '../apps/server/src/extractor.ts';
import { segmentsOf } from '../apps/server/src/extraction-client.ts';

// A fake Docling Serve: answers in its documented response shape, with no real container or OCR.
const text = (self: number, label: string, body: string, page: number) => ({
  self_ref: `#/texts/${self}`,
  label,
  text: body,
  prov: [{ page_no: page }],
});
const doclingDocument = {
  pages: { '1': {}, '2': {} },
  body: { children: [{ $ref: '#/texts/0' }, { $ref: '#/texts/1' }, { $ref: '#/texts/2' }, { $ref: '#/tables/0' }] },
  texts: [
    text(0, 'section_header', '4. Procedure', 1),
    text(1, 'text', 'Line clearance is verified before each batch.', 1),
    text(2, 'text', 'Record deviations on page two.', 2),
  ],
  tables: [
    {
      prov: [{ page_no: 2 }],
      data: {
        grid: [
          [{ text: 'Step' }, { text: 'Owner' }],
          [{ text: 'Clear line' }, { text: 'QA' }],
        ],
      },
    },
  ],
};
const fake = {
  server: undefined as unknown as Server,
  requests: [] as { path: string; body: string }[],
  confidence: 0.93 as number | undefined,
  mode: 'ok' as 'ok' | 'error' | 'slow' | 'huge',
};

fake.server = createServer((req, res) => {
  const chunks: Buffer[] = [];
  req.on('data', c => chunks.push(c));
  req.on('end', () => {
    fake.requests.push({ path: req.url!, body: Buffer.concat(chunks).toString('latin1') });
    if (req.url === '/version') return void res.end(JSON.stringify({ 'docling-serve': '9.9.9', docling: '8.8.8' }));
    if (fake.mode === 'error') return void res.writeHead(500).end('boom');
    if (fake.mode === 'huge') return void res.end('x'.repeat(2000));
    const answer = JSON.stringify({
      status: 'success',
      document: {
        json_content: doclingDocument,
        ...(fake.confidence === undefined ? {} : { confidence: { ocr_score: fake.confidence } }),
      },
    });
    if (fake.mode === 'slow') return void setTimeout(() => res.end(answer), 600);
    res.end(answer);
  });
});
await new Promise<void>(resolve => fake.server.listen(0, '127.0.0.1', resolve));
const url = `http://127.0.0.1:${(fake.server.address() as AddressInfo).port}`;

// PDFs are parsed by the extraction worker in its own process; this process only routes (invariant 10).
const worker = await ExtractWorkerProcess.start();
const service = await TestService.start();
await service.enableTestModel(await service.login('admin'));
after(async () => {
  service.close();
  fake.server.close();
  await worker.close();
});
beforeEach(() => {
  fake.requests = [];
  fake.confidence = 0.93;
  fake.mode = 'ok';
  // Each test configures the sidecar it needs on the running server.
  Object.assign(service.c.config.extraction, {
    ...loadConfig({}).extraction,
    worker: service.c.config.extraction.worker,
  });
});

const scan = () => scannedPdf([['Procedure 4 line clearance', 'Synthetic scanned page']]);
const calledConvert = () => fake.requests.filter(r => r.path === '/v1/convert/file');

async function newRun() {
  const employee = await service.login('employee');
  const run = (
    await service.request('POST', '/runs', employee, {
      mode: 'documents',
      model: 'test',
      preset: 'completeness',
      input: 'OCR check',
    })
  ).body;
  const upload = (name: string, bytes: Buffer) =>
    service.request('POST', `/runs/${run.id}/sources`, employee, { name, rawBase64: bytes.toString('base64') });
  return { employee, run, upload };
}

// @req FR-15
test('routing heuristic: empty, sparse and mixed text layers need OCR; dense ones do not', () => {
  const page = (n: number) => ({ page: 1, section: null, text: 'a'.repeat(n) });
  assert.equal(needsOcr([]), true);
  assert.equal(needsOcr([page(5), page(900)]), true); // half the pages are scans
  assert.equal(needsOcr([page(900), page(900), page(900), page(10)]), false); // one stray blank page of four
  assert.equal(needsOcr([page(30)]), true); // below the mean floor
  assert.equal(needsOcr([page(900)]), false);
});

// @req FR-15
test('docling list markers (clause numbers) are kept in the text', () => {
  const doc = {
    body: { children: [{ $ref: '#/texts/0' }] },
    texts: [{ label: 'list_item', text: 'Procedure', marker: '4.', prov: [{ page_no: 1 }] }],
  };
  assert.equal(segmentsOf(doc)[0].text, '4. Procedure');
});

// @req FR-15 M2-1
test('docling reading order keeps page and section anchors and renders tables', () => {
  const segments = segmentsOf(doclingDocument);
  assert.deepEqual(
    segments.map(s => [s.page, s.section]),
    [
      [1, '4. Procedure'],
      [2, '4. Procedure'],
    ],
  );
  assert.match(segments[1].text, /Clear line \| QA/);
});

// @req FR-15 FR-16 INV-10
test('without PIN_EXTRACTION_URL a scan is refused and text PDFs behave as before with page anchors', async () => {
  const { upload } = await newRun();
  const refused = await upload('scan.pdf', scan());
  assert.equal(refused.status, 400);
  assert.match(refused.body.message ?? refused.body.error, /OCR/);
  const ok = await upload('text.pdf', syntheticPdf());
  assert.equal(ok.status, 200);
  assert.match(ok.body.text, /Purpose/);
  assert.equal(ok.body.extractionInfo.engine, 'pdf-parse');
  assert.equal(ok.body.extractionInfo.ocrUsed, false);
  assert.equal(ok.body.chunks[0].page, 1);
  assert.equal(calledConvert().length, 0);
});

// @req FR-15 M2-2
test('a scanned PDF routes to the sidecar; provenance, anchors and the OCR caution are recorded', async () => {
  service.c.config.extraction.url = url;
  const { employee, run, upload } = await newRun();
  const first = await upload('scan.pdf', scan());
  assert.equal(first.status, 200, JSON.stringify(first.body));
  assert.equal(calledConvert().length, 1);
  assert.match(calledConvert()[0].body, /name="do_ocr"\r\n\r\ntrue/);
  assert.deepEqual(first.body.extractionInfo, {
    engine: 'docling-serve',
    version: 'docling-serve@9.9.9+docling@8.8.8',
    ocrUsed: true,
    language: 'en',
    confidence: 0.93,
    lowConfidence: false,
    pages: 2,
  });
  assert.deepEqual(
    first.body.chunks.map((c: any) => [c.page, c.section]),
    [
      [1, '4. Procedure'],
      [2, '4. Procedure'],
    ],
  );
  const hits = (await service.request('POST', `/runs/${run.id}/search`, employee, { query: 'clearance' })).body.matches;
  assert.equal(hits[0].page, 1);
  assert.equal(hits[0].section, '4. Procedure');
  assert.equal(hits[0].caution, 'OCR text, verify against source');
  assert.match(hits[0].citation, /&page=1&section=4\.%20Procedure&ocr=1$/);
  // Same bytes, same extraction: chunk ids and citations are reproducible across retained revisions.
  const second = await upload('scan.pdf', scan());
  assert.deepEqual(
    second.body.chunks.map((c: any) => c.id),
    first.body.chunks.map((c: any) => c.id),
  );
});

// @req FR-15 M2-2
test('low OCR confidence is flagged on the source and in every citation caution', async () => {
  service.c.config.extraction.url = url;
  fake.confidence = 0.41;
  const { employee, run, upload } = await newRun();
  const source = await upload('scan.pdf', scan());
  assert.equal(source.body.extractionInfo.lowConfidence, true);
  assert.equal(source.body.extractionInfo.confidence, 0.41);
  const hit = (await service.request('POST', `/runs/${run.id}/search`, employee, { query: 'clearance' })).body
    .matches[0];
  assert.match(hit.caution, /low confidence, verify against source/);
});

// @req FR-15 M2-2
test('an engine that reports no confidence is never given a made-up score but is still flagged as OCR', async () => {
  service.c.config.extraction.url = url;
  fake.confidence = undefined;
  const { employee, run, upload } = await newRun();
  const source = await upload('scan.pdf', scan());
  assert.equal(source.body.extractionInfo.confidence, null);
  assert.equal(source.body.extractionInfo.lowConfidence, false);
  const hit = (await service.request('POST', `/runs/${run.id}/search`, employee, { query: 'clearance' })).body
    .matches[0];
  assert.equal(hit.caution, 'OCR text, verify against source');
});

// @req FR-15
test('born-digital PDFs skip the sidecar unless structure extraction is enabled, and then do not claim OCR', async () => {
  service.c.config.extraction.url = url;
  const { upload } = await newRun();
  const plain = await upload('text.pdf', syntheticPdf());
  assert.equal(plain.body.extractionInfo.engine, 'pdf-parse');
  assert.equal(calledConvert().length, 0);
  service.c.config.extraction.structure = true;
  const structured = await upload('text.pdf', syntheticPdf());
  assert.equal(structured.body.extractionInfo.engine, 'docling-serve');
  assert.equal(structured.body.extractionInfo.ocrUsed, false);
  assert.equal(structured.body.extractionInfo.language, null);
  assert.match(calledConvert()[0].body, /name="do_ocr"\r\n\r\nfalse/);
});

// @req FR-15
test('sidecar failures are loud for scans and fall back to the text layer for structure-only requests', async () => {
  service.c.config.extraction.url = url;
  fake.mode = 'error';
  const { upload } = await newRun();
  assert.equal((await upload('scan.pdf', scan())).status, 502);
  service.c.config.extraction.structure = true;
  const fallback = await upload('text.pdf', syntheticPdf());
  assert.equal(fallback.status, 200);
  assert.equal(fallback.body.extractionInfo.engine, 'pdf-parse');
});

// @req FR-15
test('timeouts and oversized sidecar responses are refused', async () => {
  service.c.config.extraction.url = url;
  const { upload } = await newRun();
  fake.mode = 'slow';
  service.c.config.extraction.timeoutMs = 100;
  assert.equal((await upload('scan.pdf', scan())).status, 504);
  service.c.config.extraction.timeoutMs = loadConfig({}).extraction.timeoutMs;
  fake.mode = 'huge';
  service.c.config.extraction.maxResponseBytes = 500;
  assert.equal((await upload('scan.pdf', scan())).status, 502);
});

// @req FR-15
test('unreachable sidecar reports unavailable, not an empty document', async () => {
  service.c.config.extraction.url = 'http://127.0.0.1:1';
  const { upload } = await newRun();
  assert.equal((await upload('scan.pdf', scan())).status, 502);
});
