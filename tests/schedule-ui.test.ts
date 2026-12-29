import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  blankScheduleDraft,
  cronFor,
  defaultScheduleSettings,
  groupSchedules,
  previewSchedule,
  scheduleChip,
  validateScheduleDraft,
  type ScheduleEntry,
} from '../apps/web/src/agents/schedule-draft.ts';

const draft = { ...blankScheduleDraft(defaultScheduleSettings), timezone: 'Europe/Berlin' };

// @req FR-26 FR-13
test('presets become cron expressions', () => {
  assert.equal(cronFor({ ...draft, preset: 'hourly' }), '0 * * * *');
  assert.equal(cronFor({ ...draft, preset: 'daily', time: '07:30' }), '30 7 * * *');
  assert.equal(cronFor({ ...draft, preset: 'weekdays' }), '0 9 * * 1-5');
  assert.equal(cronFor({ ...draft, preset: 'weekly', weekday: 3 }), '0 9 * * 3');
});

// @req FR-26 FR-13
test('preview gives the next two runs and enforces the workspace minimum interval', () => {
  const preview = previewSchedule(draft, defaultScheduleSettings, Date.parse('2026-10-03T10:00:00Z'));
  assert.deepEqual(
    preview.runs.map(ms => new Date(ms).toISOString()),
    ['2026-10-04T07:00:00.000Z', '2026-10-05T07:00:00.000Z'],
  );
  const fast = { ...draft, preset: 'custom' as const, cron: '*/15 * * * *' };
  assert.match(previewSchedule(fast, defaultScheduleSettings).error ?? '', /60 minutes|1 hour|every 60/);
  assert.equal(previewSchedule(fast, { ...defaultScheduleSettings, minIntervalMinutes: 15 }).error, undefined);
});

// @req FR-26 FR-13
test('validation: hosted needs a cap, delegation within the maximum, reason and password', () => {
  const ok = {
    ...draft,
    input: 'Summarise',
    reason: 'Weekly check',
    proof: { kind: 'password' as const, password: 'x' },
  };
  assert.deepEqual(validateScheduleDraft(ok, defaultScheduleSettings, false), {});
  assert.ok(validateScheduleDraft(ok, defaultScheduleSettings, true).cap);
  assert.ok(validateScheduleDraft({ ...ok, proof: undefined }, defaultScheduleSettings, false).proof);
  assert.ok(validateScheduleDraft({ ...ok, delegationDays: '120' }, defaultScheduleSettings, false).delegation);
  assert.ok(validateScheduleDraft({ ...ok, preset: 'custom', cron: 'nope' }, defaultScheduleSettings, false).cron);
});

const entry = (extra: Partial<ScheduleEntry>): ScheduleEntry =>
  ({
    id: 's',
    version: 1,
    status: 'active',
    current: true,
    updateAvailable: false,
    pauseReason: null,
    createdAt: '2026-01-01',
    ...extra,
  }) as ScheduleEntry;

// @req FR-26 FR-13
test('status chips and grouping', () => {
  assert.equal(scheduleChip(entry({ status: 'proposed' })).label, 'Waiting for approval');
  assert.equal(scheduleChip(entry({})).label, 'Active');
  assert.equal(
    scheduleChip(entry({ status: 'paused', pauseReason: 'tool-revoked' })).label,
    'Paused: a tool was revoked',
  );
  assert.equal(scheduleChip(entry({ status: 'paused', pauseReason: 'update-available' })).label, 'Update available');
  assert.equal(scheduleChip(entry({ status: 'retired' })).label, 'Retired');
  const groups = groupSchedules([entry({}), entry({ version: 2, status: 'proposed', current: false })]);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].main.version, 1);
  assert.equal(groups[0].pending?.version, 2);
});
