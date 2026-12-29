// Engine overhead per model step on the synthetic `test` route and a loopback OpenAI-compatible stub.
// No inference and no paid calls: it measures the loop, not a model. Usage: npx tsx scripts/bench-runtime-engines.ts
import { performance } from 'node:perf_hooks';
import { Type } from '@earendil-works/pi-ai';
import type { EngineInput, RuntimeEngineName } from '@pin/runtime-pi';
import { baseRoute, engine, fakeCompletions, recorder, testRoute } from '@pin/runtime-pi/testing';

const runs = Number(process.env.BENCH_RUNS ?? 200);
const tool = {
  name: 'fixture_lookup',
  label: 'Synthetic lookup',
  description: 'Read a synthetic fixture',
  parameters: Type.Object({}),
  execute: async () => ({ content: [{ type: 'text' as const, text: 'Synthetic fixture found' }], details: {} }),
};

async function measure(name: RuntimeEngineName, input: Omit<EngineInput, 'runId'>, toolCall?: boolean) {
  const runner = engine(name, {
    allowTestProvider: true,
    ...(toolCall && { testToolCall: { name: 'fixture_lookup', args: {} } }),
  });
  const perStep: number[] = [];
  for (let i = 0; i < runs + 20; i++) {
    const started = performance.now();
    const result = await runner.run({ ...input, runId: `bench-${i}` }, recorder(input.route.maxOutputTokens).callbacks);
    if (i >= 20) perStep.push((performance.now() - started) / result.attempts);
  }
  perStep.sort((a, b) => a - b);
  const at = (q: number) => perStep[Math.floor(q * (perStep.length - 1))].toFixed(3);
  return `p50 ${at(0.5)} ms · p95 ${at(0.95)} ms`;
}

async function main() {
  const fake = await fakeCompletions([{ text: 'Synthetic streamed answer.' }]);
  const http = { ...baseRoute, route: 'private', location: 'company-private' as const, endpoint: fake.endpoint };
  const cases: Array<[string, Omit<EngineInput, 'runId'>, boolean?]> = [
    ['test route, chat', { input: 'Synthetic hello', ...testRoute, preset: 'general' }],
    ['test route, tool cycle', { input: 'Lookup', ...testRoute, preset: 'application', tools: [tool] }, true],
    ['loopback HTTP, chat', { input: 'Synthetic hello', model: 'private', route: http, preset: 'general' }],
  ];
  try {
    for (const [label, input, toolCall] of cases)
      for (const name of ['pi', 'pin'] as RuntimeEngineName[])
        console.log(`${label.padEnd(24)} ${name.padEnd(4)} ${await measure(name, input, toolCall)} per model step`);
  } finally {
    await fake.close();
  }
}

await main();
