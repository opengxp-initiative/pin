import { adminRecords } from './lib/records/admin.ts';
import { governanceRecords } from './lib/records/governance.ts';
import { groupRecords } from './lib/records/groups.ts';
import { identityRecords } from './lib/records/identity.ts';
import type { RecordSpec } from './lib/records/spec.ts';
import { workRecords } from './lib/records/work.ts';

export type { Deletion, PersonalData, Protection, RecordSpec } from './lib/records/spec.ts';
export { additiveIssues } from './lib/records/evolution.ts';
export { recordJsonSchema } from './lib/records/json-schema.ts';

/** The data dictionary: every kind the server writes to `records`, with its current schema version. */
export const recordSpecs: readonly RecordSpec[] = [
  ...identityRecords,
  ...workRecords,
  ...governanceRecords,
  ...adminRecords,
  ...groupRecords,
].sort((a, b) => a.kind.localeCompare(b.kind));

const byKind = new Map(recordSpecs.map(spec => [spec.kind, spec]));
if (byKind.size !== recordSpecs.length) throw new Error('Duplicate record kind in the data dictionary');

export const recordSpecFor = (kind: string) => byKind.get(kind);

/** Issues as `path: message` lines, empty when the record is valid. Never includes field values. */
export function recordIssues(kind: string, data: unknown): string[] {
  const spec = byKind.get(kind);
  if (!spec) return [`unknown record kind "${kind}"`];
  const result = spec.schema.safeParse(data);
  if (result.success) return [];
  return result.error.issues.map(issue => `${issue.path.join('.') || '(record)'}: ${issue.message}`);
}
