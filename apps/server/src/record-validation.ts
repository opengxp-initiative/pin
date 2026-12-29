import { recordIssues } from '@pin/core/records';
import { eventIssues } from '@pin/core/events';
import { rootLogger } from './logging.ts';

export type ValidationMode = 'strict' | 'warn';

const reported = new Set<string>();

/** Warns once per kind and issue set per process, so a hot writer cannot flood the log. Paths only, never values. */
function warnOnce(kind: string, issues: string[]) {
  const key = kind + '\n' + issues.join('\n');
  if (reported.has(key) || reported.size > 500) return;
  reported.add(key);
  const log = rootLogger();
  if (log) log.warn({ kind, issues }, 'record.invalid');
  else process.stderr.write(JSON.stringify({ level: 'warn', msg: 'record.invalid', kind, issues }) + '\n');
}

/** Refuses (strict) or reports (warn) a record that does not match its kind's schema. Runs before sealing. */
export function validateRecord(kind: string, data: unknown, mode: ValidationMode) {
  const issues = recordIssues(kind, data);
  if (!issues.length) return;
  if (mode === 'warn') return warnOnce(kind, issues);
  throw Object.assign(new Error(`Invalid ${kind} record: ${issues.slice(0, 5).join('; ')}`), {
    statusCode: 500,
    code: 'PIN_RECORD_INVALID',
  });
}

/** Refuses (strict) or reports (warn) an event whose data breaks its catalog entry. Production never loses an event. */
export function validateEvent(type: string, data: unknown, mode: ValidationMode) {
  const issues = eventIssues(type, data);
  if (!issues.length) return;
  if (mode === 'warn') return warnOnce(`event ${type}`, issues);
  throw Object.assign(new Error(`Invalid ${type} event: ${issues.join('; ')}`), {
    statusCode: 500,
    code: 'PIN_EVENT_INVALID',
  });
}
