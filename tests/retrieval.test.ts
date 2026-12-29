import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { TestService } from './harness.ts';
import { SourceIndex } from '../apps/server/src/source-index.ts';
import { brokerTools } from '../apps/server/src/tools.ts';

const chunk = (id: string, offset: number, text: string) => ({ id, offset, text });
const source = (id: string, chunks: ReturnType<typeof chunk>[]) => ({ id, name: `${id}.md`, digest: 'd' + id, chunks });

const corpus = [
  source('b', [chunk('b0', 0, 'Equipment cleaning: rinse the vessel twice and record the rinse volume.')]),
  source('a', [
    chunk('a0', 0, 'Line clearance procedure: remove all labels, packaging and batch records before the next batch.'),
    chunk('a1', 1500, 'Sampling plan for incoming raw materials.'),
  ]),
];

// @req M2-1 FR-16
test('a multi-word model query finds the right chunk', () => {
  const hits = new SourceIndex(corpus).search('line clearance procedure steps', 6);
  assert.equal(hits[0].chunkId, 'a0');
  assert.deepEqual(hits[0].terms, ['clearance', 'line', 'procedure']);
  assert.ok(hits[0].score > 0);
  assert.equal(hits[0].citation, 'pin-source:a#chunk=a0&sha256=da');
});

// @req FR-16
test('typos and prefixes still match', () => {
  const index = new SourceIndex(corpus);
  assert.equal(index.search('clearence', 6)[0].chunkId, 'a0');
  assert.equal(index.search('packag', 6)[0].chunkId, 'a0');
});

// @req FR-16
test('stopwords are ignored', () => {
  const index = new SourceIndex(corpus);
  assert.deepEqual(index.search('the and of to', 6), []);
  const hits = index.search('what is the sampling plan for the materials', 6);
  assert.equal(hits[0].chunkId, 'a1');
  assert.ok(hits.every(h => !h.terms.includes('the')));
});

// @req FR-16
test('ordering is deterministic: score, then source id, then offset', () => {
  const same = 'identical retained paragraph about gowning';
  const index = new SourceIndex([
    source('z', [chunk('z0', 0, same)]),
    source('m', [chunk('m1', 1500, same), chunk('m0', 0, same)]),
  ]);
  const order = index.search('gowning', 6).map(h => h.chunkId);
  assert.deepEqual(order, ['m0', 'm1', 'z0']);
  assert.deepEqual(
    new SourceIndex(corpus).search('batch', 6),
    new SourceIndex([...corpus].reverse()).search('batch', 6),
  );
  assert.equal(index.search('gowning', 2).length, 2);
});

let service: TestService;
let employee: string;
before(async () => {
  service = await TestService.start();
  employee = await service.login('employee');
  await service.enableTestModel(await service.login('admin'));
});
after(() => service.close());

const startRun = async (input = 'Synthetic question about line clearance') =>
  (
    await service.request('POST', '/runs', employee, {
      mode: 'documents',
      model: 'test',
      preset: 'completeness',
      input,
    })
  ).body;
const retain = (runId: string, name: string, text: string) =>
  service.request('POST', `/runs/${runId}/sources`, employee, { name, text });

// @req M2-1
test('the search route returns ranked matches with score and terms', async () => {
  const run = await startRun();
  await retain(run.id, 'sop.md', 'Line clearance procedure: remove labels and packaging.');
  await retain(run.id, 'other.md', 'Unrelated storage note.');
  const found = await service.request('POST', `/runs/${run.id}/search`, employee, {
    query: 'line clearance procedure steps',
  });
  assert.equal(found.status, 200);
  assert.equal(found.body.matches.length, 1);
  const [match] = found.body.matches;
  assert.equal(match.name, 'sop.md');
  assert.ok(match.score > 0 && match.terms.includes('clearance'));
  assert.match(match.citation, /^pin-source:[^#]+#chunk=[a-f0-9]{64}&sha256=[a-f0-9]{64}$/);
});

// @req INV-02 M2-1
test('the source_search tool refuses chunks outside the run snapshot', async () => {
  const run = await startRun();
  const inside = (await retain(run.id, 'inside.md', 'Line clearance procedure inside the snapshot.')).body;
  const outside = (await retain(run.id, 'outside.md', 'Line clearance procedure added after admission.')).body;
  const actor = await service.c.auth.actor({ headers: { authorization: 'Bearer ' + employee } } as any);
  const stored = (await service.c.store.get('run', run.id, actor))!;
  stored.sourceSnapshot = [
    { id: inside.id, digest: inside.digest, extractionDigest: inside.extractionDigest },
    { id: outside.id, digest: 'f'.repeat(64), extractionDigest: outside.extractionDigest },
  ];
  const tool = brokerTools(service.c, actor, stored).find(t => t.name === 'source_search')!;
  const result = await tool.execute('call', { query: 'line clearance' } as any, undefined, undefined, undefined as any);
  const matches = JSON.parse((result.content[0] as any).text);
  assert.deepEqual(
    matches.map((m: any) => m.sourceId),
    [inside.id],
  );
  assert.ok(matches[0].score > 0 && matches[0].terms.length > 0);
});

// @req M5-4 INV-02
test('infer keeps the user question as run.input and evaluation still binds the frozen input', async () => {
  const question = 'Synthetic question about line clearance';
  const run = await startRun(question);
  await retain(run.id, 'sop.md', 'Purpose: synthetic source text for the model.');
  const prompt = 'Evaluate the synthetic source';
  assert.equal((await service.request('POST', `/runs/${run.id}/infer`, employee, { input: prompt })).status, 200);
  let detail = (await service.request('GET', `/runs/${run.id}`, employee)).body;
  for (let i = 0; i < 100 && !['completed', 'failed'].includes(detail.run.status); i++) {
    await new Promise(resolve => setTimeout(resolve, 50));
    detail = (await service.request('GET', `/runs/${run.id}`, employee)).body;
  }
  assert.equal(detail.run.status, 'completed', JSON.stringify(detail.run));
  assert.equal(detail.run.input, question);
  assert.equal(detail.run.inferenceInput, prompt);
  assert.match(detail.run.modelInput, /Purpose: synthetic source text/);
  const admitted = detail.events.find((e: any) => e.type === 'inference.admitted');
  assert.equal(admitted.data.input, prompt);
  assert.match(admitted.data.requestDigest, /^[a-f0-9]{64}$/);

  const admin = await service.login('admin');
  const testset = (
    await service.request('POST', '/testsets', admin, {
      usecaseId: run.usecaseId,
      name: 'Retrieval binding',
      cases: [{ input: prompt, expected: 'Synthetic', rubric: 'Synthetic rubric' }],
      reason: 'Bind evaluation to the frozen inference input',
      password: service.password,
    })
  ).body;
  const reviewer = await service.login('reviewer');
  const evaluation = await service.request('POST', '/evaluations', reviewer, {
    runId: run.id,
    testsetId: testset.id,
    caseIndex: 0,
    outcome: 'pass',
    reason: 'Checked against the frozen input',
    password: service.password,
  });
  assert.equal(evaluation.status, 200, JSON.stringify(evaluation.body));
});
