import assert from 'node:assert/strict';
import { test } from 'node:test';
import { localToUtc, minSpacingMinutes, nextFire } from '../schedule-time.ts';

// @req FR-13
test('dense schedules match exhaustive local slots through gaps, folds and skipped dates', () => {
  const day = 86400000;
  for (const [timezone, date] of [
    ['Europe/Berlin', '2026-03-29'],
    ['Europe/Berlin', '2026-10-25'],
    ['Australia/Lord_Howe', '2026-10-04'],
    ['Australia/Lord_Howe', '2026-04-05'],
    ['Pacific/Apia', '2011-12-30'],
    ['Asia/Kathmandu', '2026-12-29'],
  ]) {
    const table = { kind: 'cron' as const, expression: '0,7,30,39,59 * * * *', timezone };
    const origin = Date.parse(date + 'T00:00:00Z');
    const slots: number[] = [];
    for (let hour = -48; hour < 72; hour++)
      for (const minute of [0, 7, 30, 39, 59]) slots.push(localToUtc(origin + (hour * 60 + minute) * 60000, timezone));
    slots.sort((a, b) => a - b);
    for (let i = -24; i <= 24; i++) {
      const after = origin + (day * i) / 24;
      assert.equal(
        nextFire(table, after),
        slots.find(time => time > after),
        timezone + ' ' + date + ' ' + i,
      );
    }
  }
});

// @req FR-13
test('a clock change does not cause a duplicate firing or hide the first forbidden short interval', () => {
  const table = { kind: 'cron' as const, expression: '* * * * *', timezone: 'Europe/Berlin' };
  const spring = Date.parse('2026-03-29T01:00:00Z');
  const autumn = Date.parse('2026-10-25T01:00:00Z');
  assert.equal(nextFire(table, spring), spring + 60000);
  assert.equal(nextFire(table, autumn), autumn + 3600000);
  assert.equal(minSpacingMinutes(table, autumn - 60000, 60), 1);
});
