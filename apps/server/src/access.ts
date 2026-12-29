import { requireValue, type Actor, type RecordData, type Store } from './store.ts';

/**
 * Who may open a run: its owner, or an assigned reviewer/admin on a non-chat run.
 * A role alone never opens a chat (invariant 9). Callers must already have scoped `run` to the actor's workspace.
 */
export function canOpenRun(actor: RecordData, run: RecordData): boolean {
  return (
    run.actorId === actor.id ||
    (run.mode !== 'chat' && ['reviewer', 'admin'].includes(actor.role) && Boolean(run.reviewers?.includes(actor.id)))
  );
}

/**
 * Loads a run for reading: 404 outside the actor's workspace, 403 unless `canOpenRun`. An assigned reviewer reading
 * someone else's run leaves `run.inspected` in its Trail unless `inspect: false` (a re-check of a read already
 * recorded). `privateChats: false` hides private chat runs (404).
 */
export async function openRun(
  store: Store,
  actor: Actor,
  runId: string,
  options: { privateChats?: boolean; inspect?: boolean } = {},
) {
  const run = await store.get('run', runId, actor);
  requireValue(
    run && run.workspace === actor.workspace && (options.privateChats !== false || !run.private),
    'Run not found',
    404,
  );
  requireValue(canOpenRun(actor, run), 'Run access denied', 403);
  if (actor.id !== run.actorId && options.inspect !== false)
    await store.event(actor, 'run.inspected', { purpose: 'assigned-controlled-review' }, run.id);
  return run;
}
