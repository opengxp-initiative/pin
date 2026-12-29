import type { Context } from './context.ts';
import type { Db, RecordData } from './store.ts';

/**
 * Trail events for schedules. Payloads carry a title and a link plus plain state, never model output or
 * input text, so notification delivery (in-app, webhook, email) can use them as they are.
 */
export type ScheduleEventType =
  | 'schedule.proposed'
  | 'schedule.approved'
  | 'schedule.rejected'
  | 'schedule.fired'
  | 'schedule.missed'
  | 'schedule.skipped'
  | 'schedule.paused'
  | 'schedule.resumed'
  | 'schedule.update-available'
  | 'schedule.retired';

export function scheduleEvent(
  c: Context,
  actor: RecordData,
  type: ScheduleEventType,
  head: RecordData,
  revision: RecordData,
  extra: RecordData = {},
  tx?: Db,
  runId?: string,
) {
  return c.store.event(
    actor,
    type,
    {
      scheduleId: head.id,
      version: revision.version,
      agentId: revision.agentId,
      agentVersion: revision.agentVersion,
      ownerId: head.ownerId,
      title: `Schedule for ${revision.agentName}`,
      link: `/agents?schedule=${head.id}`,
      ...extra,
    },
    runId,
    tx,
  );
}
