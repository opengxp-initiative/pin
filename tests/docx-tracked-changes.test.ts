import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { TestService } from './harness.ts';
import { ExtractWorkerProcess } from '../deploy/local-extract.ts';
import { fixtureDocx } from '../apps/server/src/documents.ts';

// Fake pandoc server in its documented JSON shape (the real one was run by hand against a tracked DOCX).
const pandoc = createServer((req, res) => {
  req.resume();
  req.on('end', () => {
    if (req.url === '/version') return void res.end('3.11');
    res.end(
      JSON.stringify({
        output:
          'Clear the line [once]{.deletion author="QA Reviewer" date="2026-09-01T10:00:00Z"}[twice]{.insertion author="QA Reviewer" date="2026-09-01T10:00:00Z"} per shift.\n',
      }),
    );
  });
});
await new Promise<void>(resolve => pandoc.listen(0, '127.0.0.1', resolve));

// The mammoth fallback runs in the extraction worker's own process, never in the server (invariant 10).
const worker = await ExtractWorkerProcess.start();
const service = await TestService.start();
await service.enableTestModel(await service.login('admin'));
after(async () => {
  service.close();
  pandoc.close();
  await worker.close();
  service.c.config.extraction.pandocUrl = undefined;
});

// @req FR-16 INV-10
test('DOCX tracked changes stay visible through the pandoc server and fall back to mammoth when it is down', async () => {
  const employee = await service.login('employee');
  const run = (
    await service.request('POST', '/runs', employee, {
      mode: 'documents',
      model: 'test',
      preset: 'completeness',
      input: 'Tracked changes',
    })
  ).body;
  const upload = async () =>
    service.request('POST', `/runs/${run.id}/sources`, employee, {
      name: 'sop.docx',
      rawBase64: (await fixtureDocx('Clear the line twice per shift.')).toString('base64'),
    });
  service.c.config.extraction.pandocUrl = `http://127.0.0.1:${(pandoc.address() as AddressInfo).port}`;
  const tracked = await upload();
  assert.equal(tracked.status, 200, JSON.stringify(tracked.body));
  assert.match(tracked.body.text, /\[deletion by QA Reviewer, 2026-09-01T10:00:00Z: once\]/);
  assert.match(tracked.body.text, /\[insertion by QA Reviewer/);
  assert.equal(tracked.body.extractionInfo.engine, 'pandoc');
  assert.equal(tracked.body.extractionInfo.trackedChanges, 2);
  service.c.config.extraction.pandocUrl = 'http://127.0.0.1:1';
  assert.equal((await upload()).body.extractionInfo.engine, 'mammoth');
});
