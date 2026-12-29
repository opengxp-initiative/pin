import type { NativeStatus } from './proposalBinding.ts';

/** The folder to show after a relaunch: the restored grant that stays open longest. Pure, for tests. */
export function pickRestored(status: NativeStatus, now = Date.now()) {
  const open = status.folders
    .map(folder => ({ ...folder, until: new Date(folder.expiresAt).getTime() }))
    .filter(folder => folder.until > now)
    .sort((a, b) => b.until - a.until);
  const folder = open[0];
  if (!folder) return undefined;
  return {
    grantId: folder.grantId,
    label: folder.label,
    expiresAt: new Date(folder.until).toISOString(),
    deviceId: status.deviceId,
  };
}
