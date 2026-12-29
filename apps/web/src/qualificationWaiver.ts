// Pure helpers for QA waivers in the qualification view. No DOM imports, so the node tests can load this file.
export interface WaiverCandidate {
  configDigest: string;
  awaiting: { testsetId: string; missing: string }[];
}
export interface WaiverRecord {
  id: string;
  testsetId: string;
  configDigest: string;
  waivedBy: string;
  reason: string;
  createdAt: string;
  route?: string;
  revisionVersion?: number;
}
interface ResultRecord {
  testsetId: string;
  configDigest: string;
  runBy: string;
}
interface Person {
  id: string;
  roles?: string[];
}

export const MIN_WAIVER_REASON = 10;
export const validWaiverReason = (reason: string) => reason.trim().length >= MIN_WAIVER_REASON;

/** What one cell of the qualification table says. A waiver is named as such, never shown as a passed result. */
export function cellLabel(candidate: WaiverCandidate, testsetId: string, waivers: WaiverRecord[]): string {
  const waiver = waivers.find(w => w.testsetId === testsetId && w.configDigest === candidate.configDigest);
  const missing = candidate.awaiting.find(a => a.testsetId === testsetId)?.missing;
  if (!missing) return waiver ? `waived by ${waiver.waivedBy}` : 'passed and reviewed';
  return missing === 'second-person review' ? 'passed, awaiting review' : 'no passing result';
}

/**
 * Offer a waiver to a person with the QA duty who did not run the tests for this set and configuration. The
 * server still checks the duty, the runner, the proposers and the fresh confirmation; this only hides what it would refuse.
 */
export function canWaive(
  actor: Person | undefined,
  candidate: WaiverCandidate,
  testsetId: string,
  results: ResultRecord[],
): boolean {
  if (!actor?.roles?.includes('qa')) return false;
  if (!candidate.awaiting.some(a => a.testsetId === testsetId)) return false;
  return !results.some(
    r => r.testsetId === testsetId && r.configDigest === candidate.configDigest && r.runBy === actor.id,
  );
}
