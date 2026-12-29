import type { ResolvedModelRoute } from '@pin/core';

export const tapHeader = 'x-tap-configured-item-id';
export interface TapReceipt {
  configuredItemId?: string;
  identityIssue?: 'missing' | 'malformed' | 'mismatch';
}

// One receipt per admitted attempt. No response bytes may reach the caller before this check.
export function checkTapIdentity(route: ResolvedModelRoute, reported: string | null | undefined, receipt: TapReceipt) {
  if (route.location !== 'company-private') return;
  if (reported == null) {
    if (!route.configuredItemId) return;
    receipt.identityIssue = 'missing';
  } else if (!/^sha256:[0-9a-f]{64}$/.test(reported)) {
    // Never retain an arbitrary response header, including comma-joined duplicate values.
    receipt.identityIssue = 'malformed';
  } else {
    receipt.configuredItemId = reported;
    if (!route.configuredItemId || route.configuredItemId === reported) return;
    receipt.identityIssue = 'mismatch';
  }
  throw Error('Tap configured item ' + receipt.identityIssue);
}
