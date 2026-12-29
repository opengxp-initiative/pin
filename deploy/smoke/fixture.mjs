import { createServer } from 'node:http';

createServer(async (req, res) => {
  if (
    req.method !== 'POST' ||
    req.url !== '/v1/chat/completions' ||
    req.headers['pin-admission-ticket'] ||
    req.headers.authorization
  )
    return res.writeHead(400).end();
  let raw = '';
  for await (const chunk of req) raw += chunk;
  const body = JSON.parse(raw);
  if (body.model !== 'synthetic' || !body.stream) return res.writeHead(422).end();
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'X-Tap-Configured-Item-Id': 'sha256:' + '1'.repeat(64) });
  const chunk = body =>
    res.write('data: ' + JSON.stringify({ id: 'smoke', object: 'chat.completion.chunk', ...body }) + '\n\n');
  chunk({
    choices: [{ index: 0, delta: { role: 'assistant', content: 'Synthetic gateway response.' }, finish_reason: null }],
  });
  chunk({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });
  chunk({ choices: [], usage: { prompt_tokens: 12, completion_tokens: 4, total_tokens: 16 } });
  res.end('data: [DONE]\n\n');
}).listen(8080, '0.0.0.0');
