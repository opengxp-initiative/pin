import { z } from 'zod';
import { requireValue, type RecordData } from './store.ts';
import { approval } from './agent-model.ts';
import { minSpacingMinutes, nextFire, parseCron, validTimezone, type Timetable } from '@pin/core/schedule-time';

export const revisionId = (scheduleId: string, version: number) => `schedule:${scheduleId}:v${version}`;
export const credentialId = (scheduleId: string) => `schedule-credential:${scheduleId}`;
export const delegationId = (scheduleId: string) => `schedule-delegation:${scheduleId}`;

export type ScheduleSettings = {
  delegationMaxDays: number;
  minIntervalMinutes: 15 | 60;
  requireIndependentApprovers: boolean;
  maxConsecutiveFailures: number;
};
export const defaultSettings: ScheduleSettings = {
  delegationMaxDays: 90,
  minIntervalMinutes: 60,
  requireIndependentApprovers: false,
  maxConsecutiveFailures: 3,
};

export const settingsBody = z
  .object({
    delegationMaxDays: z.number().int().min(1).max(365),
    minIntervalMinutes: z.union([z.literal(15), z.literal(60)]),
    requireIndependentApprovers: z.boolean(),
    maxConsecutiveFailures: z.number().int().min(1).max(10),
    ...approval,
  })
  .strict();

const timing = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('cron'), expression: z.string().trim().min(9).max(100) }),
  z.object({ kind: z.literal('interval'), intervalMinutes: z.number().int().min(15).max(43200) }),
]);

export const contentSchema = z
  .object({
    agentId: z.string().min(1).max(200),
    agentVersion: z.number().int().min(1),
    input: z.string().trim().min(1).max(12000),
    timing,
    timezone: z.string().min(1).max(60).default('UTC'),
    catchUp: z.enum(['skip', 'once']).default('skip'),
    startingDeadlineMinutes: z.number().int().min(1).max(60).optional(),
    requireTools: z.boolean().default(true),
    capUsdPerFiring: z.number().min(0).max(4.5).default(0),
    delegationDays: z.number().int().min(1).max(365).optional(),
  })
  .strict();
export type ScheduleContent = z.infer<typeof contentSchema>;

export const proposeBody = contentSchema.extend(approval).strict();
export const reviseBody = contentSchema.partial().extend(approval).strict();
export const decisionBody = z
  .object({
    decision: z.enum(['approve', 'reject', 'retire', 'pause', 'resume']),
    expectedVersion: z.number().int().min(1),
    ...approval,
  })
  .strict();

export const timetableOf = (content: RecordData, anchor: number): Timetable =>
  content.timing.kind === 'cron'
    ? { kind: 'cron', expression: content.timing.expression, timezone: content.timezone }
    : { kind: 'interval', intervalMinutes: content.timing.intervalMinutes, anchor };

/** Validates the timetable against workspace settings and fills defaults that depend on it. */
export function normalizeContent(content: ScheduleContent, settings: ScheduleSettings, now: number): ScheduleContent {
  requireValue(validTimezone(content.timezone), 'Unknown time zone; use an IANA name such as Europe/Berlin');
  if (content.timing.kind === 'cron')
    try {
      parseCron(content.timing.expression);
    } catch (error) {
      requireValue(false, (error as Error).message);
    }
  const table = timetableOf(content, now - (now % 60000));
  const spacing = spacingOf(table, now, settings.minIntervalMinutes);
  requireValue(
    spacing >= settings.minIntervalMinutes,
    `This workspace allows at most one firing every ${settings.minIntervalMinutes} minutes`,
  );
  const deadline = Math.floor(Math.min(spacing / 2, 60));
  const startingDeadlineMinutes = content.startingDeadlineMinutes ?? deadline;
  requireValue(
    startingDeadlineMinutes <= deadline,
    `The starting deadline may be at most ${deadline} minutes (half the interval, up to one hour)`,
  );
  const delegationDays = content.delegationDays ?? settings.delegationMaxDays;
  requireValue(
    delegationDays <= settings.delegationMaxDays,
    `Delegation may last at most ${settings.delegationMaxDays} days in this workspace`,
  );
  return { ...content, startingDeadlineMinutes, delegationDays };
}

/** A valid expression that never comes due (31 February) is the proposer's error, not a server fault. */
function spacingOf(table: Timetable, now: number, minIntervalMinutes: number) {
  try {
    nextFire(table, now);
    return minSpacingMinutes(table, now, minIntervalMinutes);
  } catch (error) {
    requireValue(false, (error as Error).message);
  }
}

export function pickContent(revision: RecordData): ScheduleContent {
  const { agentId, agentVersion, input, timing, timezone, catchUp, startingDeadlineMinutes, requireTools } = revision;
  return {
    agentId,
    agentVersion,
    input,
    timing,
    timezone,
    catchUp,
    startingDeadlineMinutes,
    requireTools,
    capUsdPerFiring: revision.capUsdPerFiring,
    delegationDays: revision.delegationDays,
  };
}

export function makeRevision(
  actor: RecordData,
  scheduleId: string,
  version: number,
  content: ScheduleContent,
  reason: string,
  agentName: string,
) {
  return {
    id: revisionId(scheduleId, version),
    scheduleId,
    version,
    workspace: actor.workspace,
    ...content,
    agentName,
    reason,
    proposedBy: actor.id,
    createdAt: new Date().toISOString(),
  };
}

/** Pause reasons the UI explains. The hint is plain text for the owner. */
export const pauseHints: Record<string, string> = {
  'owner-left': 'The owner left the workspace. A new owner must propose this schedule again.',
  delegation: 'The delegation behind this schedule expired or was revoked. Submit it again for approval.',
  'update-available': 'A newer version of this agent was approved. Propose the schedule against it.',
  'agent-retired': 'The agent was retired.',
  'tool-revoked': 'A tool this agent needs was revoked. Edit the schedule to continue; a new version needs approval.',
  model: 'The agent’s model route is no longer approved.',
  failures: 'Too many runs failed in a row.',
  manual: 'Paused by a person.',
};

/** Members never see anything beyond what the schedule itself holds; the live agent state is computed by the caller. */
export function view(head: RecordData, revision: RecordData, extra: RecordData = {}) {
  const { id, ...content } = revision;
  return {
    ...content,
    ...head.versions[revision.version],
    id: head.id,
    revisionId: id,
    ownerId: head.ownerId,
    status:
      head.versions[revision.version]?.status === 'approved' ? head.status : head.versions[revision.version]?.status,
    scheduleStatus: head.status,
    pauseReason: head.pauseReason ?? null,
    pauseHint: head.pauseReason ? (pauseHints[head.pauseReason] ?? null) : null,
    nextFireAt: head.status === 'active' ? head.nextFireAt : null,
    lastFireAt: head.lastFireAt ?? null,
    consecutiveFailures: head.consecutiveFailures ?? 0,
    delegationExpiresAt: head.delegationExpiresAt ?? null,
    current: head.approvedVersion === revision.version,
    ...extra,
  };
}
