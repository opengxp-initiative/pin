import { readFileSync } from 'node:fs';
const values = Object.fromEntries(
  readFileSync('secrets/deploy.env', 'utf8')
    .trim()
    .split('\n')
    .map(s => s.split('=')),
);
const base = process.env.PIN_DEMO_BASE ?? 'http://localhost:3000';
const login = await fetch(base + '/api/v1/auth/login', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ username: 'employee', password: values.PIN_BOOTSTRAP_PASSWORD }),
});
const auth = (await login.json()) as any;
if (!login.ok) throw new Error('Login failed');
const model = process.argv.includes('--hosted') ? 'deepseek' : 'local';
const res = await fetch(base + '/api/v1/runs', {
  method: 'POST',
  headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + auth.token },
  body: JSON.stringify({
    mode: 'chat',
    model,
    preset: 'general',
    input:
      'Synthetic training fixture only. Write one brief sentence explaining why a working draft needs human review. Do not include analysis or reasoning.',
  }),
});
const run = (await res.json()) as any;
if (!res.ok) throw new Error(run.error);
console.log('Admitted synthetic run', run.id, model);
for (let i = 0; i < 140; i++) {
  const response = await fetch(base + '/api/v1/runs/' + run.id, { headers: { Authorization: 'Bearer ' + auth.token } });
  const detail = (await response.json()) as any;
  if (['completed', 'failed', 'cancelled', 'interrupted'].includes(detail.run?.status)) {
    console.log(
      JSON.stringify({
        id: run.id,
        status: detail.run.status,
        output: detail.run.output,
        error: detail.run.error,
        modelConfig: detail.run.modelConfig,
        events: detail.events.length,
      }),
    );
    break;
  }
  await new Promise(resolve => setTimeout(resolve, 500));
}
console.log(
  'Persistent budget',
  await (await fetch(base + '/api/v1/budget', { headers: { Authorization: 'Bearer ' + auth.token } })).json(),
);
