import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PDFParse } from 'pdf-parse';
import { renderPackPdf } from '../apps/server/src/qualification-pack-pdf.ts';

const digest = 'a'.repeat(64);
const manifest = {
  generatedAt: '2030-01-02T03:04:05.000Z',
  generatedBy: 'qa',
  usecase: { id: 'uc-1', approvedVersion: 1 },
  versions: [{ version: 1, name: 'Synthetic summaries', status: 'approved', proposedBy: 'a', reason: 'Synthetic' }],
  trail: Array.from({ length: 90 }, (_, i) => ({
    seq: i + 1,
    type: 'x.y',
    actorId: 'qa',
    createdAt: '2030-01-02T00:00:00Z',
    hash: digest,
  })),
  limitations: ['Plain "quotes", café and an unencodable 中 character'],
};

// @req FR-08
test('the pack PDF is byte-identical for the same manifest, splits long digests and breaks pages', async () => {
  const first = await renderPackPdf(manifest, digest);
  const second = await renderPackPdf(structuredClone(manifest), digest);
  assert.ok(first.equals(second));
  assert.equal(first.subarray(0, 5).toString(), '%PDF-');
  assert.ok(!(await renderPackPdf({ ...manifest, generatedBy: 'other' }, digest)).equals(first));
  const parser = new PDFParse({ data: new Uint8Array(first) });
  try {
    const result = await parser.getText();
    assert.ok(result.pages.length >= 2, 'ninety Trail rows continue on a second page');
    const text = result.pages
      .map(p => p.text)
      .join('\n')
      .replace(/\s+/g, '');
    assert.ok(text.includes(digest));
    assert.ok(text.includes('café'));
  } finally {
    await parser.destroy();
  }
});
