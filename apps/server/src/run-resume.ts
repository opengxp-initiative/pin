// The replay rule for resuming an interrupted run; the transition itself is in run-lifecycle.ts.
import type pg from 'pg';
import type { ReplayClass } from './qualification-config.ts';
import type { RecordData, Scope } from './store.ts';

/** Bounds repeated resumes of one run after repeated interruptions. */
export const MAX_RESUMES = 2;

export type ResumeCheck = { resumable: boolean; reason: string; tools: Record<string, ReplayClass> };
export type TrailEvent = { type: string; data?: any };

/** A later run in the conversation already continued from the history before this one. */
export async function newerRun(client: pg.Pool | pg.PoolClient, scope: Scope, run: RecordData) {
  const sql = `SELECT 1 FROM records WHERE kind='run' AND workspace=$1 AND data->>'conversationId'=$2
               AND (data->>'createdAt', id) > ($3,$5) AND tenant=$4 LIMIT 1`;
  return Boolean(
    (await client.query(sql, [scope.workspace, run.conversationId, run.createdAt, scope.tenant, run.id])).rowCount,
  );
}

/**
 * Whether an interrupted run may run again. Every tool it started must be `safe` in the replay classes frozen into
 * the run at creation; a run from before those classes counts its tools as `unsafe`. The model call is sent and
 * budgeted again; the interrupted attempt's uncertain spend keeps counting until reconciled.
 */
export function resumeCheck(run: RecordData, events: TrailEvent[], continued: boolean): ResumeCheck {
  const started = [
    ...new Set(events.filter(e => e.type === 'tool_execution_start').map(e => String(e.data?.toolName))),
  ];
  const tools = Object.fromEntries(started.map(tool => [tool, run.toolReplay?.[tool] ?? 'unsafe'])) as Record<
    string,
    ReplayClass
  >;
  const unsafe = started.filter(tool => tools[tool] !== 'safe');
  const refuse = (reason: string) => ({ resumable: false, reason, tools });
  if (run.status !== 'interrupted') return refuse('Only an interrupted run can be resumed');
  if (run.erased) return refuse('The run content was erased');
  if ((run.resumeCount ?? 0) >= MAX_RESUMES) return refuse('This run was resumed too often; start a new run');
  if (continued) return refuse('A later message continued this conversation; start a new run');
  if (events.some(e => e.type.startsWith('command.')))
    return refuse('A command was dispatched under this run; reconcile it instead');
  if (unsafe.length)
    return refuse(`It started ${unsafe.join(', ')}, which may have had an effect and is never run again`);
  const reason = started.length ? `Started only replay-safe reads (${started.join(', ')})` : 'No tool had started';
  return { resumable: true, reason, tools };
}
