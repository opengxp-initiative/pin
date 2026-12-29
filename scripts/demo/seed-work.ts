import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Demo } from './api.ts';

const fixtures = resolve(dirname(fileURLToPath(import.meta.url)), '../../deploy/demo-fixtures');
export const documents = {
  clearance: 'SOP-101-line-clearance.md',
  deviation: 'SOP-215-deviation-handling.md',
  training: 'TRN-204-gowning-training.md',
};
const text = (file: string) => readFileSync(join(fixtures, file), 'utf8');

async function untilDone(demo: Demo, runId: string) {
  for (let i = 0; i < 100; i++) {
    const run = await demo.as('employee', 'GET', `/runs/${runId}`);
    if (['completed', 'failed', 'cancelled'].includes(run.run.status)) return run.run;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error(`Run ${runId} did not finish`);
}

/** One finished chat on the free test route. */
export async function seedChat(demo: Demo) {
  const chat = await demo.as('employee', 'POST', '/runs', {
    mode: 'chat',
    model: 'test',
    preset: 'general',
    input: 'Draft a short checklist for training a new packaging-line operator. Synthetic example only.',
  });
  const run = await untilDone(demo, chat.id);
  if (run.status !== 'completed') throw new Error(`The demo chat ended as ${run.status}`);
}

async function documentsRun(demo: Demo, usecaseId: string, input: string, files: string[]) {
  const run = await demo.as('employee', 'POST', '/runs', {
    mode: 'documents',
    model: 'test',
    preset: 'completeness',
    usecaseId,
    input,
  });
  for (const file of files)
    await demo.as('employee', 'POST', `/runs/${run.id}/sources`, { name: file, text: text(file) });
  const analysis = await demo.as('employee', 'POST', `/runs/${run.id}/analyze`, {
    destination: 'completeness-review.md',
  });
  return analysis.proposal as { id: string; digest: string; destination: string };
}

/**
 * Two controlled documents runs. The first keeps its proposal waiting for the reviewer (the gap in TRN-204 shows
 * in the completeness report). The second is reviewed and approved. Nothing is written to a folder or application.
 */
export async function seedDocumentRuns(demo: Demo, usecaseId: string) {
  await documentsRun(demo, usecaseId, 'Check the completeness of the synthetic gowning training record.', [
    documents.training,
    documents.clearance,
  ]);
  const approved = await documentsRun(demo, usecaseId, 'Check the completeness of the synthetic deviation SOP.', [
    documents.deviation,
  ]);
  await demo.as(
    'reviewer',
    'POST',
    `/proposals/${approved.id}/decision`,
    demo.confirm({
      decision: 'approve',
      digest: approved.digest,
      destination: approved.destination,
      reason: 'Reviewed the synthetic completeness report',
      approvalMeaning: 'Reviewed exact content',
    }),
  );
}

/** Notifications come from the Trail events above, through the real rules. One tick turns them into rows. */
export async function seedNotifications(demo: Demo) {
  await demo.internals.notifier.tick();
}
