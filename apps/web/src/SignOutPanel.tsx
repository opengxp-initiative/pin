import { useEffect, useState } from 'react';
import { native, type PinApi } from './api';
import { useDisconnectMac } from './disconnect';
import { DisconnectProblem } from './DisconnectProblem';
import { ModalBackdrop } from './modal';
import { signOutWarning } from './proposalBinding';
import './signout.css';

export type SignOutMode = 'signOut' | 'disconnect';

interface Props {
  api: PinApi;
  actorId?: string;
  mode: SignOutMode;
  logout: () => void;
  onClose: () => void;
}

/**
 * Confirmation for ending a session in the Mac app. It first says what survives: approved drafts keep waiting,
 * and the paired device stays on this Mac unless the user explicitly disconnects it.
 */
export function SignOutPanel({ api, actorId, mode, logout, onClose }: Props) {
  const waiting = useWaitingDrafts(api);
  const { step, disconnect, removeHere } = useDisconnectMac(api, actorId, true, logout);
  const busy = step.kind === 'working';
  const warning = signOutWarning(waiting);
  // Disconnecting is destructive: Escape and a click beside the panel do not dismiss it.
  return (
    <ModalBackdrop className="signout-backdrop" onDismiss={mode === 'signOut' ? onClose : undefined}>
      <div
        className="signout-panel"
        role="dialog"
        aria-modal="true"
        aria-label={mode === 'signOut' ? 'Sign out' : 'Disconnect this Mac'}
      >
        {warning && <p className="callout">{warning}</p>}
        <p className="caption">
          Signing out keeps this Mac paired for you. “Disconnect This Mac” revokes it on the server and forgets it here;
          drafts prepared on it then need a new review.
        </p>
        <DisconnectProblem step={step} onRetry={() => void disconnect()} onRemoveHere={() => void removeHere()} />
        <div className="button-row">
          {mode === 'signOut' ? (
            <button className="primary" onClick={logout}>
              Sign Out
            </button>
          ) : (
            step.kind !== 'serverFailed' && (
              <button className="primary" disabled={busy} onClick={() => void disconnect()}>
                {busy ? 'Disconnecting…' : 'Disconnect and Sign Out'}
              </button>
            )
          )}
          {/* Focused first: Enter right after opening must not disconnect or sign out. */}
          <button className="secondary" autoFocus disabled={busy} onClick={onClose}>
            Cancel
          </button>
        </div>
      </div>
    </ModalBackdrop>
  );
}

// A courtesy count of approved drafts waiting on this Mac; never blocks sign-out.
function useWaitingDrafts(api: PinApi) {
  const [waiting, setWaiting] = useState(0);
  useEffect(() => {
    let live = true;
    (async () => {
      try {
        await api.connectNative();
        const { deviceId } = await native<{ deviceId: string }>('native_status');
        const drafts = await api.get<unknown[]>(`/devices/${deviceId}/pending-writes`);
        if (live) setWaiting(drafts.length);
      } catch {
        // The warning is a courtesy; never block sign-out on it.
      }
    })();
    return () => {
      live = false;
    };
  }, [api]);
  return waiting;
}
