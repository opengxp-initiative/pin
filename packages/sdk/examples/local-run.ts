import { PinClient } from '../client.ts';

const baseUrl = process.env.PIN_API_URL;
const token = process.env.PIN_API_TOKEN;
if (!baseUrl || !token) throw new Error('Set PIN_API_URL and PIN_API_TOKEN for a scoped Pin API identity.');

const pin = new PinClient(baseUrl, token);
const created = await pin.createRun({
  mode: 'chat',
  model: 'local',
  preset: 'general',
  input: 'In a synthetic deviation scenario, list two neutral follow-up questions. Do not infer a root cause.',
});
console.log(`Created run ${created.id} using model route ${created.model}.`);

let cursor = 0;
for (let attempt = 0; attempt < 60; attempt += 1) {
  const [detail, newEvents] = await Promise.all([pin.getRun(created.id), pin.events(created.id, cursor)]);
  for (const event of newEvents) {
    cursor = Math.max(cursor, event.seq);
    console.log(`event ${event.seq}: ${event.type}`);
  }
  if (['completed', 'failed', 'cancelled', 'interrupted'].includes(detail.run.status)) {
    console.log(`Run status: ${detail.run.status}`);
    if (detail.run.output) console.log(detail.run.output);
    if (detail.run.error) console.error(detail.run.error);
    process.exitCode = detail.run.status === 'completed' ? 0 : 1;
    break;
  }
  await new Promise(resolve => setTimeout(resolve, 1000));
  if (attempt === 59) throw new Error(`Run ${created.id} did not finish within 60 seconds.`);
}
