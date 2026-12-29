import { useState } from 'react';
import { message, native, type PinApi } from './api';

export type DisconnectStep =
  | { kind: 'idle' }
  | { kind: 'working' }
  /** The server did not revoke the device; it stays authorised there. Offer retry or local removal only. */
  | { kind: 'serverFailed'; reason: string }
  | { kind: 'localFailed'; reason: string };

export const stillAuthorised =
  'Until it is revoked, this Mac stays authorised for your account on the server: an administrator can revoke it under People in the Administration console, and it lapses on its own within 12 hours.';

/**
 * "Disconnect This Mac": first revoke the paired device on the server (`DELETE /me/devices/:id`), then forget it
 * here. If the server cannot be reached, nothing is removed silently: the person retries or removes it from this
 * Mac only, after being told it stays authorised. `connect` is true in the main window, which may pair natively.
 */
export function useDisconnectMac(api: PinApi, actorId: string | undefined, connect: boolean, onDone: () => void) {
  const [step, setStep] = useState<DisconnectStep>({ kind: 'idle' });

  async function disconnect() {
    setStep({ kind: 'working' });
    try {
      await unpairOnServer(api, connect);
    } catch (failure) {
      return setStep({ kind: 'serverFailed', reason: message(failure) });
    }
    await removeHere();
  }

  async function removeHere() {
    setStep({ kind: 'working' });
    try {
      await native('disconnect_service', { actorId });
    } catch (failure) {
      return setStep({ kind: 'localFailed', reason: message(failure) });
    }
    setStep({ kind: 'idle' });
    onDone();
  }

  return { step, disconnect, removeHere, reset: () => setStep({ kind: 'idle' }) };
}

async function unpairOnServer(api: PinApi, connect: boolean) {
  if (connect) await api.connectNative();
  let deviceId: string;
  try {
    ({ deviceId } = await native<{ deviceId: string }>('native_status'));
  } catch {
    throw new Error(
      'Pin has no open connection to this Mac’s device, so it cannot tell the server which one to revoke.',
    );
  }
  try {
    await api.delete(`/me/devices/${encodeURIComponent(deviceId)}`);
  } catch (failure) {
    // Already unpaired (or revoked by an administrator): the server holds nothing to revoke.
    if ((failure as { status?: unknown }).status !== 404) throw failure;
  }
}
