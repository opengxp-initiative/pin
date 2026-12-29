// Pure helpers for the Schedule sheet and Schedules list. No DOM imports, so the node tests can load this file.
import type { FreshProof } from '@pin/core';
import { minSpacingMinutes, nextFire, parseCron, validTimezone } from '@pin/core/schedule-time';

export type Preset = 'hourly' | 'daily' | 'weekdays' | 'weekly' | 'custom';
export type CatchUp = 'skip' | 'once';

export interface ScheduleSettings {
  delegationMaxDays: number;
  minIntervalMinutes: 15 | 60;
  requireIndependentApprovers: boolean;
  maxConsecutiveFailures: number;
}

export const defaultScheduleSettings: ScheduleSettings = {
  delegationMaxDays: 90,
  minIntervalMinutes: 60,
  requireIndependentApprovers: false,
  maxConsecutiveFailures: 3,
};

export interface ScheduleEntry {
  id: string;
  revisionId: string;
  version: number;
  status: string;
  scheduleStatus: string;
  current: boolean;
  agentId: string;
  agentName: string;
  agentVersion: number;
  agentApprovedVersion: number | null;
  updateAvailable: boolean;
  ownerId: string;
  proposedBy: string;
  input: string;
  timing: { kind: 'cron'; expression: string } | { kind: 'interval'; intervalMinutes: number };
  timezone: string;
  catchUp: CatchUp;
  startingDeadlineMinutes: number;
  capUsdPerFiring: number;
  delegationDays: number;
  reason: string;
  pauseReason: string | null;
  pauseHint: string | null;
  nextFireAt: number | null;
  lastFireAt: string | null;
  consecutiveFailures: number;
  delegationExpiresAt: number | null;
  createdAt: string;
  decisionReason?: string;
}

export interface Firing {
  id: string;
  fireTime: string;
  outcome: 'run' | 'skipped' | 'missed' | 'failed' | 'interrupted' | 'claimed';
  reason?: string;
  runId?: string;
  catchUp: boolean;
}

export interface ScheduleDraft {
  preset: Preset;
  time: string;
  weekday: number;
  cron: string;
  timezone: string;
  catchUp: CatchUp;
  capUsd: string;
  delegationDays: string;
  input: string;
  reason: string;
  /** A password or an SSO step-up ticket from the shared Reauth control. */
  proof?: FreshProof;
}

export const localZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';

export const blankScheduleDraft = (settings: ScheduleSettings): ScheduleDraft => ({
  preset: 'daily',
  time: '09:00',
  weekday: 1,
  cron: '0 9 * * 1-5',
  timezone: localZone(),
  catchUp: 'skip',
  capUsd: '0',
  delegationDays: String(settings.delegationMaxDays),
  input: '',
  reason: '',
});

export const weekdayNames = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

/** The five-field cron the chosen preset stands for. The server only ever sees this expression and the zone. */
export function cronFor(draft: ScheduleDraft) {
  const [hour, minute] = draft.time.split(':').map(part => Number(part));
  if (draft.preset === 'hourly') return '0 * * * *';
  if (draft.preset === 'custom') return draft.cron.trim();
  const day = draft.preset === 'weekdays' ? '1-5' : draft.preset === 'weekly' ? String(draft.weekday) : '*';
  return `${minute} ${hour} * * ${day}`;
}

export type ScheduleField = 'cron' | 'timezone' | 'time' | 'input' | 'cap' | 'delegation' | 'reason' | 'proof';

export interface SchedulePreview {
  runs: number[];
  spacing: number;
  error?: string;
}

/** Next two runs and the shortest gap, or why the timetable is not valid. Mirrors the server's limits. */
export function previewSchedule(draft: ScheduleDraft, settings: ScheduleSettings, now = Date.now()): SchedulePreview {
  const empty = { runs: [], spacing: 0 };
  if (!validTimezone(draft.timezone)) return { ...empty, error: 'Choose a time zone such as Europe/Berlin.' };
  if (draft.preset !== 'hourly' && draft.preset !== 'custom' && !/^\d{2}:\d{2}$/.test(draft.time))
    return { ...empty, error: 'Choose a time of day.' };
  try {
    const expression = cronFor(draft);
    parseCron(expression);
    const table = { kind: 'cron' as const, expression, timezone: draft.timezone };
    const first = nextFire(table, now);
    // The limit ends the search at the first gap below it; a dense expression is slow to search in full.
    const spacing = minSpacingMinutes(table, now, settings.minIntervalMinutes);
    if (spacing < settings.minIntervalMinutes)
      return { ...empty, error: `This workspace allows one run every ${settings.minIntervalMinutes} minutes at most.` };
    return { runs: [first, nextFire(table, first)], spacing };
  } catch (error) {
    return { ...empty, error: (error as Error).message };
  }
}

/** Longest allowed start delay for a late run: half the shortest gap, up to an hour. */
export const deadlineMinutes = (spacing: number) => Math.floor(Math.min(spacing / 2, 60));

export function validateScheduleDraft(draft: ScheduleDraft, settings: ScheduleSettings, hosted: boolean) {
  const problems: Partial<Record<ScheduleField, string>> = {};
  const preview = previewSchedule(draft, settings);
  if (preview.error)
    problems[draft.preset === 'custom' ? 'cron' : validTimezone(draft.timezone) ? 'time' : 'timezone'] = preview.error;
  if (!draft.input.trim()) problems.input = 'Say what the agent should do each time.';
  const days = Number(draft.delegationDays);
  if (!Number.isInteger(days) || days < 1 || days > settings.delegationMaxDays)
    problems.delegation = `Choose 1 to ${settings.delegationMaxDays} days.`;
  const cap = Number(draft.capUsd);
  if (!Number.isFinite(cap) || cap < 0 || cap > 4.5) problems.cap = 'Enter an amount from 0 to 4.50.';
  else if (hosted && cap <= 0) problems.cap = 'A hosted model needs a cost cap above 0.';
  if (draft.reason.trim().length < 3) problems.reason = 'Tell the approver why this schedule is needed.';
  if (!draft.proof) problems.proof = 'Confirm it is you.';
  return problems;
}

export function schedulePayload(draft: ScheduleDraft, agent: { id: string; version: number }) {
  return {
    agentId: agent.id,
    agentVersion: agent.version,
    input: draft.input.trim(),
    timing: { kind: 'cron' as const, expression: cronFor(draft) },
    timezone: draft.timezone,
    catchUp: draft.catchUp,
    capUsdPerFiring: Number(draft.capUsd),
    delegationDays: Number(draft.delegationDays),
    reason: draft.reason.trim(),
    ...(draft.proof ? { proof: draft.proof } : {}),
  };
}

/** Plain-language timetable for lists and the approver view. */
export function describeTiming(entry: Pick<ScheduleEntry, 'timing' | 'timezone'>) {
  if (entry.timing.kind === 'interval') return `Every ${entry.timing.intervalMinutes} minutes`;
  const [minute, hour, , , day] = entry.timing.expression.split(' ');
  const clock = /^\d+$/.test(minute) && /^\d+$/.test(hour) ? `${hour.padStart(2, '0')}:${minute.padStart(2, '0')}` : '';
  if (entry.timing.expression === '0 * * * *') return `Hourly (${entry.timezone})`;
  if (clock && day === '*') return `Daily at ${clock} (${entry.timezone})`;
  if (clock && day === '1-5') return `Weekdays at ${clock} (${entry.timezone})`;
  if (clock && /^[0-6]$/.test(day)) return `${weekdayNames[Number(day)]}s at ${clock} (${entry.timezone})`;
  return `Cron ${entry.timing.expression} (${entry.timezone})`;
}

const pauseLabels: Record<string, string> = {
  'owner-left': 'owner left',
  delegation: 'delegation ended',
  'tool-revoked': 'a tool was revoked',
  'agent-retired': 'agent retired',
  model: 'model not approved',
  failures: 'repeated failures',
  manual: 'paused by a person',
};

/** Chip text and tone for the schedule's current state. */
export function scheduleChip(entry: ScheduleEntry): {
  label: string;
  tone: 'wait' | 'ok' | 'pause' | 'update' | 'off';
} {
  if (entry.status === 'proposed') return { label: 'Waiting for approval', tone: 'wait' };
  if (entry.status === 'rejected') return { label: 'Rejected', tone: 'off' };
  if (entry.status === 'retired') return { label: 'Retired', tone: 'off' };
  if (entry.status === 'paused' && entry.pauseReason === 'update-available')
    return { label: 'Update available', tone: 'update' };
  if (entry.status === 'paused')
    return { label: `Paused: ${pauseLabels[entry.pauseReason ?? ''] ?? 'see details'}`, tone: 'pause' };
  if (entry.updateAvailable) return { label: 'Update available', tone: 'update' };
  return { label: 'Active', tone: 'ok' };
}

export interface ScheduleGroup {
  /** The version that is, or last was, in force; otherwise the latest proposal. */
  main: ScheduleEntry;
  /** A newer version still waiting for a decision. */
  pending?: ScheduleEntry;
}

/** One row per schedule: its approved (or latest) version, and any newer proposal beside it. */
export function groupSchedules(entries: ScheduleEntry[]): ScheduleGroup[] {
  const byId = new Map<string, ScheduleEntry[]>();
  for (const entry of entries) byId.set(entry.id, [...(byId.get(entry.id) ?? []), entry]);
  return [...byId.values()]
    .map(versions => {
      const sorted = [...versions].sort((a, b) => a.version - b.version);
      const pending = sorted.filter(entry => entry.status === 'proposed').at(-1);
      const live = sorted.find(entry => entry.current) ?? sorted.filter(entry => entry.status !== 'superseded').at(-1);
      const main = live ?? sorted.at(-1)!;
      return { main, pending: pending && pending.version !== main.version ? pending : undefined };
    })
    .sort((a, b) => b.main.createdAt.localeCompare(a.main.createdAt));
}

export const firingLabel = (firing: Firing) =>
  firing.outcome === 'run'
    ? firing.catchUp
      ? 'Ran late (catch-up)'
      : 'Ran'
    : firing.outcome === 'missed'
      ? 'Missed'
      : firing.outcome === 'skipped'
        ? `Skipped: ${firing.reason ?? 'not started'}`
        : firing.outcome === 'failed'
          ? `Could not start: ${firing.reason ?? 'unknown'}`
          : firing.outcome === 'interrupted'
            ? 'Interrupted by a restart'
            : 'Starting';

export function formatInZone(ms: number, timezone: string) {
  try {
    return new Intl.DateTimeFormat(undefined, { timeZone: timezone, dateStyle: 'medium', timeStyle: 'short' }).format(
      ms,
    );
  } catch {
    return new Date(ms).toISOString();
  }
}
