import { validateRecord, type ValidationMode } from './record-validation.ts';
import type { Db, RecordData, Scope } from './store.ts';
import { nextFire, type Timetable } from '@pin/core/schedule-time';

/** Starts later than this after its slot still count as on time: the tick is not exact. */
export const GRACE_MS = 120_000;
const MAX_SLOTS = 50;

export type Plan = { fire?: number; catchUp: boolean; missed: number[]; next: number };

/**
 * Decides what the slots that came due since the last tick become. At most one slot fires: the latest one, if it is
 * on time or (policy `once`) within the starting deadline. Every other slot is missed. There is never a backfill.
 */
export function planSlots(table: Timetable, due: number, now: number, catchUp: string, deadlineMinutes: number): Plan {
  const slots: number[] = [];
  for (let slot = due; slot <= now && slots.length < MAX_SLOTS; slot = nextFire(table, slot)) slots.push(slot);
  const latest = slots.at(-1)!;
  const late = now - latest;
  const onTime = late <= GRACE_MS;
  const withinDeadline = catchUp === 'once' && late <= deadlineMinutes * 60_000;
  const fire = onTime || withinDeadline ? latest : undefined;
  return {
    fire,
    catchUp: fire !== undefined && !onTime,
    missed: slots.filter(slot => slot !== fire),
    next: nextFire(table, now),
  };
}

export const fireKey = (scheduleId: string, slot: number) => `${scheduleId}:${new Date(slot).toISOString()}`;

/**
 * Claims one slot. The record id is the unique key `scheduleId:fireTime` in the workspace, so a second claim of the
 * same slot (another replica, a restart) inserts nothing and returns false.
 */
export async function insertFiring(tx: Db, scope: Scope, firing: RecordData, validation: ValidationMode) {
  validateRecord('schedule-firing', firing, validation);
  const result = await tx.query(
    `INSERT INTO records(id,kind,workspace,tenant,data) VALUES($1,'schedule-firing',$2,$3,$4)
     ON CONFLICT(workspace,id) DO NOTHING RETURNING id`,
    [firing.id, scope.workspace, scope.tenant, firing],
  );
  return result.rowCount === 1;
}

export function newFiring(head: RecordData, version: number, slot: number, outcome: string, extra: RecordData = {}) {
  return {
    id: fireKey(head.id, slot),
    scheduleId: head.id,
    version,
    workspace: head.workspace,
    fireTime: new Date(slot).toISOString(),
    outcome,
    catchUp: false,
    settled: false,
    ...extra,
  };
}
