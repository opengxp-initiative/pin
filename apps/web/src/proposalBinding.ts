// Where an approved document draft can be written, and the one thing the author does next.
export interface NativeStatus {
  deviceId: string;
  folders: { grantId: string; label: string; expiresAt: string | number }[];
}
export interface BoundProposal {
  deviceId?: string;
  grantId?: string;
  folderLabel?: string;
}
export type Binding =
  | { kind: 'unbound' }
  | { kind: 'web'; deviceName?: string }
  | { kind: 'unknown' }
  | { kind: 'other-device'; deviceName?: string }
  | { kind: 'ready' }
  | { kind: 'rebind'; grantId: string; label: string }
  | { kind: 'reopen'; label: string }
  | { kind: 'folder-changed' };
export type NextAction = 'execute' | 'rebind' | 'choose' | 'review' | undefined;

export interface BindingInput {
  proposal: BoundProposal;
  /** undefined when this is not the desktop app; 'error' when its status could not be read. */
  native: NativeStatus | 'error' | undefined;
  /** The Mac proved, since approval, that the opened folder is not the approved one. */
  folderChanged: boolean;
  deviceName?: string;
  now: number;
}

export function bindingFor({ proposal, native, folderChanged, deviceName, now }: BindingInput): Binding {
  if (!proposal.deviceId || !proposal.grantId) return { kind: 'unbound' };
  if (!native) return { kind: 'web', deviceName };
  if (native === 'error') return { kind: 'unknown' };
  if (native.deviceId !== proposal.deviceId) return { kind: 'other-device', deviceName };
  if (folderChanged) return { kind: 'folder-changed' };
  const live = native.folders.filter(folder => Date.parse(String(folder.expiresAt)) > now);
  if (live.some(folder => folder.grantId === proposal.grantId)) return { kind: 'ready' };
  const label = proposal.folderLabel ?? 'the approved folder';
  const reopened = live.find(folder => folder.label === proposal.folderLabel);
  return reopened ? { kind: 'rebind', grantId: reopened.grantId, label } : { kind: 'reopen', label };
}

export function bindingLine(binding: Binding): string {
  switch (binding.kind) {
    case 'ready':
      return 'Approved — ready to write on this Mac';
    case 'reopen':
      return `Approved — open folder ‘${binding.label}’ again to continue`;
    case 'rebind':
      return `Approved — folder ‘${binding.label}’ is open again; connect the draft to it to continue`;
    case 'folder-changed':
      return 'Folder changed since approval — request a new review';
    case 'other-device':
      return `Approved on another Mac (‘${binding.deviceName ?? 'unnamed device'}’). Writes happen on the device that prepared the draft.`;
    case 'web':
      return `Approved. Writes happen on the Mac that prepared the draft (‘${binding.deviceName ?? 'unnamed device'}’).`;
    case 'unknown':
      return 'Approved — this Mac’s folder status could not be read. Try again.';
    case 'unbound':
      return 'Approved, but this uploaded draft has no Mac folder binding, so it cannot be written locally.';
  }
}

export function nextAction(binding: Binding, nativeAvailable: boolean): NextAction {
  switch (binding.kind) {
    case 'ready':
      return 'execute';
    case 'rebind':
      return 'rebind';
    case 'reopen':
      return 'choose';
    case 'folder-changed':
      return 'review';
    case 'other-device':
      return nativeAvailable ? 'review' : undefined;
    default:
      return undefined;
  }
}

export const actionLabel: Record<Exclude<NextAction, undefined>, string> = {
  execute: 'Execute reviewed action',
  rebind: 'Re-bind to this folder',
  choose: 'Choose folder',
  review: 'Request new review',
};

export function signOutWarning(waiting: number): string | undefined {
  if (waiting < 1) return undefined;
  const subject = waiting === 1 ? '1 approved draft waiting' : `${waiting} approved drafts waiting`;
  const pronoun = waiting === 1 ? 'It stays' : 'They stay';
  return `You have ${subject} to be written. ${pronoun} waiting and you can finish after signing back in.`;
}
