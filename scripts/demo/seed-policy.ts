import { existsSync, statSync } from 'node:fs';
import { demoScope } from '../../apps/server/src/store.ts';
import type { Demo } from './api.ts';

/** True when a provider key file is configured and not empty. The key itself is never read here. */
export function keyConfigured(env: NodeJS.ProcessEnv = process.env) {
  const file = env.PIN_DEEPSEEK_KEY_FILE;
  return Boolean(file && existsSync(file) && statSync(file).size > 0);
}

/**
 * Allows the approved routes the demo may use. The registry itself already holds `test` and `deepseek`
 * (seeded at startup) and `local` when the PIN_LOCAL_* variables were set. Nothing here sends a request to a model.
 */
export async function seedModelPolicy(demo: Demo, env: NodeJS.ProcessEnv = process.env) {
  const heads = await demo.internals.store.list('model', demoScope);
  const approved = new Set(heads.filter(head => head.approvedVersion != null).map(head => head.route as string));
  const wanted = ['test'];
  if (approved.has('deepseek') && keyConfigured(env)) wanted.push('deepseek');
  if (approved.has('local')) wanted.push('local');
  const policy = await demo.as('admin', 'GET', '/policy');
  // Replaces the shipped list: the demo allows exactly the routes it can use.
  const models = wanted;
  await demo.as(
    'admin',
    'PUT',
    '/policy',
    demo.confirm({ ...policy, models, reason: 'Synthetic demo: approved routes for the demo workspace' }),
  );
  return wanted;
}

/** The shipped defaults, saved as an explicit first version so the screen shows who set it and why. */
export async function seedRetention(demo: Demo) {
  await demo.as(
    'admin',
    'PUT',
    '/retention/policy',
    demo.confirm({
      version: 0,
      chat: { defaultDays: 90, maxDays: 730 },
      agentRun: { defaultDays: 90, maxDays: 730 },
      telemetry: { defaultDays: 30, maxDays: 90 },
      backupDays: 30,
      reason: 'Synthetic demo: retention policy defaults',
    }),
  );
}

export const glossary = [
  { term: 'Project Falcon', category: 'Project codename', action: 'block' },
  { term: 'SYN-COMPOUND-42', category: 'Compound code', action: 'mask' },
  { term: 'Orion Pharma account', category: 'Customer', action: 'warn' },
] as const;

export async function seedPrivacyGlossary(demo: Demo) {
  const stored = await demo.as('admin', 'GET', '/privacy/screening');
  const { policy, kindActions, patterns } = stored.rules;
  await demo.as(
    'admin',
    'PUT',
    '/privacy/screening',
    demo.confirm({
      rules: { policy, kindActions, patterns, terms: glossary },
      expectedVersion: stored.version,
      reason: 'Synthetic demo: example glossary terms',
    }),
  );
}
