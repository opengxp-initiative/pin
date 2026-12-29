/** Timetable arithmetic for schedules: five-field cron in an IANA zone, and fixed intervals. All results are UTC ms. */
const MINUTE = 60_000;
const DAY = 86_400_000;

export type Timetable =
  | { kind: 'cron'; expression: string; timezone: string }
  | { kind: 'interval'; intervalMinutes: number; anchor: number };

type Field = { values: Set<number>; any: boolean };
type Cron = { minute: Field; hour: Field; dom: Field; month: Field; dow: Field };

const fieldRanges: [number, number][] = [
  [0, 59],
  [0, 23],
  [1, 31],
  [1, 12],
  [0, 7],
];

function parseField(text: string, [low, high]: [number, number]): Field {
  const values = new Set<number>();
  for (const part of text.split(',')) {
    const match = /^(\*|\d+)(?:-(\d+))?(?:\/(\d+))?$/.exec(part);
    if (!match || (match[1] === '*' && match[2])) throw new Error(`Invalid cron field "${text}"`);
    const step = match[3] ? Number(match[3]) : 1;
    const start = match[1] === '*' ? low : Number(match[1]);
    const end = match[1] === '*' ? high : match[2] ? Number(match[2]) : match[3] ? high : start;
    if (step < 1 || start < low || end > high || start > end) throw new Error(`Cron value out of range in "${text}"`);
    for (let value = start; value <= end; value += step) values.add(value);
  }
  return { values, any: text === '*' };
}

export function parseCron(expression: string): Cron {
  const parts = expression.trim().split(/\s+/);
  if (parts.length !== 5) throw new Error('Cron needs five fields: minute hour day month weekday');
  const [minute, hour, dom, month, dow] = parts.map((part, index) => parseField(part, fieldRanges[index]));
  if (dow.values.has(7)) dow.values.add(0);
  return { minute, hour, dom, month, dow };
}

export function validTimezone(timezone: string) {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: timezone });
    return timezone.includes('/') || timezone === 'UTC';
  } catch {
    return false;
  }
}

const formatters = new Map<string, Intl.DateTimeFormat>();
function wallClock(utc: number, timezone: string) {
  let format = formatters.get(timezone);
  if (!format) {
    format = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
    });
    formatters.set(timezone, format);
  }
  const p: Record<string, number> = {};
  for (const part of format.formatToParts(new Date(utc)))
    if (part.type !== 'literal') p[part.type] = Number(part.value);
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute);
}

/** Offset of the zone from UTC at an instant, in ms. */
const offsetAt = (utc: number, timezone: string) => wallClock(utc, timezone) - Math.floor(utc / MINUTE) * MINUTE;

/**
 * Local wall-clock (as a UTC-labelled ms value) to the instant it happens.
 * Ambiguous times (clocks go back) take the first occurrence; nonexistent ones (clocks go forward) the first valid instant after.
 */
export function localToUtc(wall: number, timezone: string) {
  const guesses = [wall, wall - DAY, wall + DAY].map(probe => wall - offsetAt(probe, timezone));
  const valid = guesses.filter(utc => wallClock(utc, timezone) === wall).sort((a, b) => a - b);
  if (valid.length) return valid[0];
  let probe = Math.min(...guesses);
  while (wallClock(probe, timezone) < wall) probe += MINUTE;
  return probe;
}

function matchesDay(cron: Cron, year: number, month: number, day: number) {
  if (!cron.month.values.has(month)) return false;
  const weekday = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
  const domHit = cron.dom.values.has(day);
  const dowHit = cron.dow.values.has(weekday);
  if (cron.dom.any || cron.dow.any) return domHit && dowHit;
  return domHit || dowHit;
}

function nextCron(cron: Cron, timezone: string, after: number) {
  const startWall = wallClock(after, timezone) - DAY;
  const minutes = [...cron.minute.values].sort((a, b) => a - b);
  const hours = [...cron.hour.values].sort((a, b) => a - b);
  for (let offset = 0; offset < 400; offset++) {
    const date = new Date(startWall - (startWall % DAY) + offset * DAY);
    const [year, month, day] = [date.getUTCFullYear(), date.getUTCMonth() + 1, date.getUTCDate()];
    if (!matchesDay(cron, year, month, day)) continue;
    // Local slots map to nondecreasing instants. A skipped interval collapses to the first
    // valid instant and a repeated interval uses its first occurrence. Find the first strictly
    // later slot without converting every minute of every candidate day.
    let low = 0;
    let high = hours.length * minutes.length;
    let hit: number | undefined;
    while (low < high) {
      const mid = Math.floor((low + high) / 2);
      const hour = hours[Math.floor(mid / minutes.length)];
      const minute = minutes[mid % minutes.length];
      const time = localToUtc(Date.UTC(year, month - 1, day, hour, minute), timezone);
      if (time <= after) low = mid + 1;
      else {
        hit = time;
        high = mid;
      }
    }
    if (hit !== undefined) return hit;
  }
  throw new Error('Cron expression does not fire within the next 400 days');
}

/** The first firing strictly after `after`. */
export function nextFire(table: Timetable, after: number) {
  if (table.kind === 'interval') {
    const span = table.intervalMinutes * MINUTE;
    return table.anchor + (Math.floor((after - table.anchor) / span) + 1) * span;
  }
  return nextCron(parseCron(table.expression), table.timezone, after);
}

/**
 * Smallest gap between consecutive firings over the next 100 firings. Sizes the minimum interval and catch-up deadline.
 * A caller that only refuses gaps below `stopBelow` passes it: the search ends at the first such gap, because a dense
 * expression (every minute) needs only two firings to rule it out.
 */
export function minSpacingMinutes(table: Timetable, from: number, stopBelow = 0) {
  if (table.kind === 'interval') return table.intervalMinutes;
  let previous = nextFire(table, from);
  let smallest = Infinity;
  for (let i = 0; i < 100 && smallest >= stopBelow; i++) {
    const next = nextFire(table, previous);
    smallest = Math.min(smallest, (next - previous) / MINUTE);
    previous = next;
  }
  return smallest;
}
