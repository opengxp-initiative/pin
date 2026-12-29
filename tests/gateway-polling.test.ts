// The compatible gateway follows its run in process: a long completion must not use up the caller's rate limit.
process.env.PIN_RATE_API_PER_MINUTE = '15';
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { TestService } from './harness.ts';

let service: TestService;
let fake: Server;
let fakeUrl: string;
let replyAfterMs = 0;

// Minimal OpenAI-compatible streaming endpoint that answers after a delay, as a slow local model would.
function startSlowModel() {
  return new Promise<void>(resolve => {
    fake = createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        const chunk = (body: object) =>
          `data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', ...body })}\n\n`;
        const choice = (delta: object, finish: string | null) => ({
          choices: [{ index: 0, delta, finish_reason: finish }],
        });
        setTimeout(() => {
          res.writeHead(200, { 'Content-Type': 'text/event-stream' });
          res.write(chunk(choice({ role: 'assistant', content: 'Synthetic slow reply' }, null)));
          res.write(chunk(choice({}, 'stop')));
          res.write(chunk({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 } }));
          res.end('data: [DONE]\n\n');
        }, replyAfterMs);
      });
    }).listen(0, '127.0.0.1', () => {
      fakeUrl = `http://127.0.0.1:${(fake.address() as { port: number }).port}/v1`;
      resolve();
    });
  });
}

before(async () => {
  await startSlowModel();
  service = await TestService.start();
  const admin = await service.login('admin');
  const reviewer = await service.login('reviewer');
  const proposed = await service.request('POST', '/models', admin, {
    route: 'local',
    modelId: 'slow-local-1',
    endpoint: fakeUrl,
    location: 'company-private',
    trust: 'operator-attested',
    provenanceKind: 'mutable-alias',
    provenance: 'Synthetic slow endpoint standing in for owner-hosted inference',
    dataLocation: 'Test host loopback',
    reason: 'Register synthetic model route',
    password: service.password,
  });
  assert.equal(proposed.status, 200, JSON.stringify(proposed.body));
  const decided = await service.request('POST', '/models/local/decision', reviewer, {
    decision: 'approve',
    expectedVersion: proposed.body.version,
    reason: 'Checked endpoint and provenance',
    password: service.password,
  });
  assert.equal(decided.status, 200, JSON.stringify(decided.body));
});
after(async () => {
  fake.close();
  await service.close();
});

const complete = (token: string, stream = false) =>
  service.app.inject({
    method: 'POST',
    url: '/v1/chat/completions',
    headers: { authorization: 'Bearer ' + token },
    payload: { model: 'slow-local-1', stream, messages: [{ role: 'user', content: 'Synthetic hello' }] },
  });

// @req M1-7 FR-22
test('a completion slower than the rate-limit budget of its own polling still returns its answer', async () => {
  replyAfterMs = 3000;
  const token = await service.login('employee');
  const reply = await complete(token);
  assert.equal(reply.statusCode, 200, reply.body);
  assert.match(reply.json().choices[0].message.content, /Synthetic slow reply/);
  // The caller's limit is left for the caller: the gateway call itself and the run it admits.
  const me = await service.app.inject({
    method: 'GET',
    url: '/api/v1/me',
    headers: { authorization: 'Bearer ' + token },
  });
  assert.equal(me.statusCode, 200, me.body);
  assert.ok(Number(me.headers['x-ratelimit-remaining']) >= 10, `remaining ${me.headers['x-ratelimit-remaining']}`);
});

// @req M1-7 M5-2
test('a stream whose caller signs out ends with an error chunk instead of staying open', async () => {
  replyAfterMs = 2000;
  const token = await service.login('employee');
  const pending = complete(token, true);
  await new Promise(resolve => setTimeout(resolve, 500));
  const logout = await service.request('POST', '/auth/logout', token);
  assert.equal(logout.status, 200, JSON.stringify(logout.body));
  const timeout = new Promise<'open'>(resolve => setTimeout(() => resolve('open'), 8000).unref());
  const ended = await Promise.race([pending, timeout]);
  assert.notEqual(ended, 'open', 'the stream was left open');
  const body = (ended as Awaited<typeof pending>).body;
  assert.match(body, /"error"/);
  assert.match(body, /\[DONE\]\n\n$/);
  assert.ok(!body.includes('Synthetic slow reply'), 'nothing is streamed after access ended');
});

// @req M1-7 FR-22
test('a stream delivers the answer as deltas, then one finishing chunk and [DONE]', async () => {
  replyAfterMs = 300;
  const token = await service.login('employee');
  const reply = await complete(token, true);
  assert.equal(reply.statusCode, 200, reply.body);
  const chunks = reply.body
    .split('\n\n')
    .filter(line => line.startsWith('data: {'))
    .map(line => JSON.parse(line.slice('data: '.length)));
  const text = chunks.map(chunk => chunk.choices?.[0]?.delta?.content ?? '').join('');
  assert.equal(text, 'Synthetic slow reply');
  const last = chunks.at(-1);
  assert.deepEqual([last.choices[0].finish_reason, last.pinStatus], ['stop', 'completed']);
  assert.equal(chunks.filter(chunk => chunk.choices?.[0]?.finish_reason).length, 1);
  assert.match(reply.body, /data: \[DONE\]\n\n$/);
});
