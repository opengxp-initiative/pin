/** When a workspace's budget periods reset. Monthly, UTC midnight on day 1 unless an administrator changes it. */
export interface PeriodSettings {
  resetDay: number; // 1-28, so every month has it
  utcOffsetMinutes: number; // fixed offset from UTC; there is no daylight-saving handling
}

export const defaultPeriod: PeriodSettings = { resetDay: 1, utcOffsetMinutes: 0 };

const MINUTE = 60_000;

/** Start (as a UTC instant) of the monthly period that contains `now`. */
export function periodStart(now: Date, settings: PeriodSettings = defaultPeriod): Date {
  const local = new Date(now.getTime() + settings.utcOffsetMinutes * MINUTE);
  const month = local.getUTCMonth() - (local.getUTCDate() < settings.resetDay ? 1 : 0);
  const startLocal = Date.UTC(local.getUTCFullYear(), month, settings.resetDay);
  return new Date(startLocal - settings.utcOffsetMinutes * MINUTE);
}

/** First instant of the next period, shown to users as "resets on". */
export function periodEnd(now: Date, settings: PeriodSettings = defaultPeriod): Date {
  const local = new Date(periodStart(now, settings).getTime() + settings.utcOffsetMinutes * MINUTE);
  const next = Date.UTC(local.getUTCFullYear(), local.getUTCMonth() + 1, settings.resetDay);
  return new Date(next - settings.utcOffsetMinutes * MINUTE);
}
