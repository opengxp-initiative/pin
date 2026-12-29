import { useEffect, useState } from 'react';
import { native, nativeAvailable, type PinApi, type Proposal } from './api';
import type { WorkspaceState } from './useWorkspace';
import { Icon } from './ui';
import { actionLabel, bindingFor, bindingLine, nextAction, type Binding, type NativeStatus } from './proposalBinding';

const notices: Partial<Record<string, string>> = {
  execute: 'Action dispatched. The retained command receipt shows its outcome.',
  review: 'A new revision was sent for review. The old draft no longer writes.',
};

interface Folder {
  grantId: string;
  label: string;
  expiresAt: string;
  deviceId: string;
}

/** Reads this Mac's device and open folders and decides where the draft stands. */
export function useBinding(proposal: Proposal, api: PinApi, state: WorkspaceState) {
  const [status, setStatus] = useState<NativeStatus | 'error' | undefined>();
  const [deviceName, setDeviceName] = useState<string>();
  const [changedFrom, setChangedFrom] = useState<string>();
  const document = proposal.kind === 'document' && !!proposal.deviceId;
  const watch = [proposal.id, proposal.grantId, proposal.status, state.grant?.grantId];
  useEffect(() => {
    if (!document || !nativeAvailable) return;
    api
      .connectNative()
      .then(() => native<NativeStatus>('native_status'))
      .then(setStatus, () => setStatus('error'));
  }, watch);
  useEffect(() => {
    if (!document || !proposal.deviceId) return;
    api.get<{ name: string }>(`/devices/${proposal.deviceId}`).then(
      device => setDeviceName(device.name),
      () => undefined,
    );
  }, [proposal.deviceId]);
  const binding = bindingFor({
    proposal,
    native: nativeAvailable ? status : undefined,
    folderChanged: changedFrom === `${proposal.id}:${proposal.grantId}`,
    deviceName,
    now: Date.now(),
  });
  return { binding, markChanged: () => setChangedFrom(`${proposal.id}:${proposal.grantId}`) };
}

/** One status line and the single next action for an approved, unwritten Mac draft. */
export function ProposalNextStep({
  proposal,
  binding,
  markChanged,
  state,
  api,
  execute,
}: {
  proposal: Proposal;
  binding: Binding;
  markChanged: () => void;
  state: WorkspaceState;
  api: PinApi;
  execute: () => Promise<void>;
}) {
  const action = nextAction(binding, nativeAvailable);
  const run = {
    execute,
    rebind: () => rebind(binding.kind === 'rebind' ? binding.grantId : ''),
    choose: chooseFolder,
    review: requestNewReview,
  };

  async function rebind(grantId: string) {
    const result = await native<{ rebound: boolean }>('rebind_draft', { proposalId: proposal.id, grantId });
    if (!result.rebound) markChanged();
  }
  async function openFolder(): Promise<Folder> {
    await api.connectNative();
    const selected = await native<Folder>('select_folder');
    state.setGrant(selected);
    state.setLocalFiles(
      await native<{ relativePath: string; size: number; format: string }[]>('list_files', {
        grantId: selected.grantId,
      }),
    );
    return selected;
  }
  async function chooseFolder() {
    const selected = await openFolder();
    if (selected.grantId !== proposal.grantId) await rebind(selected.grantId);
  }
  // A new revision with the same content goes to review again, bound to the folder open on this Mac.
  async function requestNewReview() {
    const folder = state.grant ?? (await openFolder());
    const snapshot = await native<{ destinationDigest: string | null; destinationContent?: string }>(
      'destination_snapshot',
      { grantId: folder.grantId, relativePath: proposal.destination },
    );
    await api.post(`/proposals/${proposal.id}/revise`, {
      ...snapshot,
      deviceId: folder.deviceId,
      grantId: folder.grantId,
    });
  }

  return (
    <div className="execute-row next-step">
      <p>{bindingLine(binding)}</p>
      {action && (
        <button
          className={action === 'review' ? 'secondary' : 'primary'}
          disabled={state.busy}
          onClick={() => void state.action(run[action], notices[action])}
        >
          {state.busy && action === 'execute' ? 'Executing…' : actionLabel[action]}
          <Icon name="arrow" size={17} />
        </button>
      )}
    </div>
  );
}
