import { useEffect, useState } from 'react';
import { native as invokeNative, nativeAvailable, type PinApi, type Proposal } from './api';
import type { WorkspaceState } from './useWorkspace';
import { Icon } from './ui';

/** Observes the destination from the paired Mac; the Mac reports only what it can prove. */
function MacCheck({ proposal, state }: { proposal: Proposal; state: WorkspaceState }) {
  const thisDevice = nativeAvailable && !!proposal.deviceId && state.grant?.deviceId === proposal.deviceId;
  if (!thisDevice)
    return (
      <p className="caption">
        This write ran on a paired computer. Open the Pin desktop app on that device and select the same folder in
        Documents to check the file.
      </p>
    );
  async function check() {
    await state.action(async () => {
      const result = await invokeNative<{ status: string }>('reconcile_command', { commandId: proposal.commandId });
      if (state.detail) await state.refreshDetail(state.detail.run.id);
      state.setNotice(`File checked on this Mac. The command is now recorded as ${result.status}.`);
    });
  }
  return (
    <>
      <p className="caption">
        Pin reads the destination inside your granted folder and compares it with the approved digest. It never writes.
      </p>
      <button className="secondary" disabled={state.busy || !proposal.commandId} onClick={() => void check()}>
        Check file on this Mac
      </button>
    </>
  );
}

/** Recovery actions for a command whose outcome is unknown, or that failed definitively. */
export function CommandRecovery({
  proposal,
  api,
  state,
  retry,
}: {
  proposal: Proposal;
  api: PinApi;
  state: WorkspaceState;
  retry: () => void;
}) {
  const native = proposal.kind === 'document';
  async function checkReceipt() {
    await state.action(async () => {
      await api.post(`/commands/${proposal.commandId}/reconcile`, {});
      if (state.detail) await state.refreshDetail(state.detail.run.id);
    }, 'Receipt checked. The command outcome was recorded in the Trail.');
  }
  if (proposal.status === 'uncertain') {
    return (
      <div className="execute-row">
        <p className="error">
          The outcome is uncertain. Pin does not retry blindly: check the retained receipt for this same command first.
        </p>
        {native ? (
          <MacCheck proposal={proposal} state={state} />
        ) : (
          <button
            className="secondary"
            disabled={state.busy || !proposal.commandId}
            onClick={() => void checkReceipt()}
          >
            Check receipt
          </button>
        )}
      </div>
    );
  }
  if (proposal.status === 'failed') return <Failed proposal={proposal} api={api} state={state} retry={retry} />;
  return null;
}

/**
 * A definite failure: the reason from the retained receipt (permission denied, disk full, changed source) and a
 * retry. A failed document write committed nothing; its temporary file was removed.
 */
function Failed({
  proposal,
  api,
  state,
  retry,
}: {
  proposal: Proposal;
  api: PinApi;
  state: WorkspaceState;
  retry: () => void;
}) {
  const reason = useFailureReason(api, proposal.commandId, state.busy);
  const document = proposal.kind === 'document';
  return (
    <div className="execute-row">
      <div className="error" role="alert">
        <p>
          {document
            ? 'The file was not written. Nothing in the folder was changed.'
            : 'The command failed definitively.'}
          {reason && ` Reason: ${reason}`}
        </p>
        <p className="caption">
          {document
            ? 'Fix the cause (free disk space, or give your account write access to the folder), then retry. A retry reuses the same command ID and re-checks authority, sources and destination.'
            : 'A retry reuses the same command ID and re-checks authority and source revisions.'}
        </p>
      </div>
      <button className="primary" disabled={state.busy} onClick={retry}>
        Retry
        <Icon name="arrow" size={17} />
      </button>
    </div>
  );
}

// Re-read after each attempt (busy turns false): a retry that fails again may fail for another reason.
function useFailureReason(api: PinApi, commandId: string | undefined, busy: boolean) {
  const [reason, setReason] = useState('');
  useEffect(() => {
    if (!commandId || busy) return;
    let live = true;
    api.get<{ receipt?: { error?: unknown } }>(`/commands/${commandId}`).then(
      command => live && setReason(typeof command.receipt?.error === 'string' ? command.receipt.error : ''),
      () => undefined,
    );
    return () => void (live = false);
  }, [api, commandId, busy]);
  return reason;
}
