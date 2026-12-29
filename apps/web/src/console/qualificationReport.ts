import type { IqOqBundle, IqOqReportSummary } from '@pin/sdk/types';
import type { AdminChange } from '../adminChange.ts';

export const reportsPath = '/admin/iq-oq/reports';

export function reportPath(id: string) {
  if (!/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(id)) throw Error('Invalid report ID.');
  return reportsPath + '/' + id;
}

// Only retry a recorded, unsigned v2 report. A legacy report may carry its anchor inside the manifest.
export function reportStatus(summary: IqOqReportSummary, bundle: IqOqBundle) {
  const { manifest, attestation } = bundle;
  if (
    !summary.id ||
    manifest.id !== summary.id ||
    manifest.kind !== 'pin.iq-oq' ||
    !summary.resultDigest ||
    summary.resultDigest !== manifest.resultDigest ||
    summary.verdict !== manifest.verdict
  )
    throw Error('This report no longer matches the list. Refresh before continuing.');
  const path = reportPath(summary.id);
  if (attestation?.anchor.signature) return { label: 'Witness signature attached' };
  if (manifest.version === 1) return { label: 'Legacy report. Inspect its original anchor offline.' };
  if (manifest.version !== 2 || attestation !== null || 'anchor' in manifest)
    throw Error('Unrecognized signature state. Check the original report.');
  const retry: AdminChange = {
    method: 'POST',
    path: path + '/attest',
    label: 'Retry witness signing for report ' + summary.id + ' (' + summary.verdict + ')',
    body: {},
    notice: 'Witness signature recorded. Verify the exported evidence independently.',
  };
  return { label: 'No witness signature. Check witness availability before retrying.', retry };
}
