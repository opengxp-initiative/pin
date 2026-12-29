import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { TestService } from './harness.ts';

const service = await TestService.start();
after(() => service.close());

// The Mac client sends the native snapshot verbatim; a new destination arrives as null.
// @req FR-16 INV-05
test('completeness accepts a null destination snapshot for a new file', async () => {
  const employee = await service.login('employee');
  await service.enableTestModel(await service.login('admin'));
  const run = (
    await service.request('POST', '/runs', employee, {
      mode: 'documents',
      model: 'test',
      preset: 'completeness',
      input: 'Synthetic check',
    })
  ).body;
  const source = await service.request('POST', `/runs/${run.id}/sources`, employee, {
    name: 'sop.md',
    text: 'Purpose: synthetic.',
  });
  assert.equal(source.status, 200);
  const analyzed = await service.request('POST', `/runs/${run.id}/analyze`, employee, {
    destination: 'pin-draft.md',
    format: 'md',
    destinationDigest: null,
    destinationContent: null,
  });
  assert.equal(analyzed.status, 200, JSON.stringify(analyzed.body));
  assert.equal(analyzed.body.proposal.destination, 'pin-draft.md');
  const conversations = (await service.request('GET', '/conversations', employee)).body;
  assert.equal(conversations.find((c: any) => c.id === run.conversationId)?.mode, 'documents');
});
