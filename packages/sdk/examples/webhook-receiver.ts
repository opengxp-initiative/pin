import { createServer } from 'node:http';
import { verifyWebhook } from '../webhook.ts';

// PIN_WEBHOOK_SECRETS: the subscription's `whsec_...` secret; list both secrets, comma separated, while rotating.
const secrets = (process.env.PIN_WEBHOOK_SECRETS ?? '').split(',').filter(Boolean);
if (!secrets.length) throw new Error('Set PIN_WEBHOOK_SECRETS to the subscription secret (whsec_...).');

const handled = new Set<string>();

createServer(async (req, res) => {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk);
  const rawBody = Buffer.concat(chunks).toString('utf8');
  try {
    const { id } = verifyWebhook(secrets, req.headers, rawBody);
    // At-least-once delivery: a retry carries the same webhook-id, so acknowledge it without acting twice.
    if (!handled.has(id)) {
      handled.add(id);
      console.log('event', JSON.parse(rawBody));
    }
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ received: true }));
  } catch (error) {
    res.writeHead(401).end((error as Error).message);
  }
}).listen(Number(process.env.PORT ?? 8787));
