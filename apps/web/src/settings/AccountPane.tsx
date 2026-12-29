import { useState } from 'react';
import { native as nativeCall, type PinApi, type Profile } from '../api';
import { useDisconnectMac } from '../disconnect';
import { DisconnectProblem } from '../DisconnectProblem';
import { signOutWarning } from '../proposalBinding';
import { Field, Form } from './Form';
import { ServerField } from './ServerField';
import { BudgetField } from './BudgetField';

interface Props {
  api: PinApi;
  profile?: Profile;
  native: boolean;
  serviceUrl: string;
  signOut: () => void;
}

type Step = 'idle' | 'signOut' | 'disconnect';

// Same semantics as the sign-out guard: signing out keeps the paired Mac; disconnecting revokes it on the server and
// forgets it here. Disconnect is offered whenever the native bridge exists; nothing it needs is read first.
// Settings never pairs (connect_service would reset open folders), so it revokes the device the main window holds.
export function AccountPane({ api, profile, native, serviceUrl, signOut }: Props) {
  const [step, setStep] = useState<Step>('idle');
  const [waiting, setWaiting] = useState(0);
  const actor = profile?.actor;
  const { step: problem, disconnect, removeHere, reset } = useDisconnectMac(api, actor?.id, false, signOut);
  const busy = problem.kind === 'working';

  async function begin(next: Step) {
    reset();
    setStep(next);
    setWaiting(native ? await pendingDrafts(api) : 0);
  }
  const warning = signOutWarning(waiting);
  return (
    <Form>
      <Field label="Signed in as">
        <strong>{actor?.name ?? 'Connecting…'}</strong>
      </Field>
      <Field label="Role">{actor?.role ?? '—'}</Field>
      <Field label="Workspace">{actor?.workspace ?? '—'}</Field>
      <BudgetField api={api} />
      <ServerField native={native} serviceUrl={serviceUrl} />
      <Field>
        <div className="button-row">
          <button className="secondary" onClick={() => void begin('signOut')}>
            Sign Out…
          </button>
          {native && (
            <button className="secondary" onClick={() => void begin('disconnect')}>
              Disconnect This Mac…
            </button>
          )}
        </div>
      </Field>
      {step !== 'idle' && (
        <Field>
          <div role="group" aria-label={step === 'signOut' ? 'Sign out' : 'Disconnect this Mac'}>
            {warning && <p className="callout">{warning}</p>}
            {native && (
              <p className="settings-help">
                Signing out keeps this Mac paired for you. “Disconnect This Mac” revokes it on the server and forgets it
                here; drafts prepared on it then need a new review.
              </p>
            )}
            <DisconnectProblem
              step={problem}
              onRetry={() => void disconnect()}
              onRemoveHere={() => void removeHere()}
            />
            <div className="button-row">
              {step === 'signOut' ? (
                <button className="primary" onClick={signOut}>
                  Sign Out
                </button>
              ) : (
                problem.kind !== 'serverFailed' && (
                  <button className="primary" disabled={busy} onClick={() => void disconnect()}>
                    {busy ? 'Disconnecting…' : 'Disconnect and Sign Out'}
                  </button>
                )
              )}
              <button className="text-button" disabled={busy} onClick={() => setStep('idle')}>
                Cancel
              </button>
            </div>
          </div>
        </Field>
      )}
    </Form>
  );
}

// Courtesy only: read-only, and never blocks sign-out. It must not call connect_service, which would reset this Mac's open folders.
async function pendingDrafts(api: PinApi): Promise<number> {
  try {
    const { deviceId } = await nativeCall<{ deviceId: string }>('native_status');
    return (await api.get<unknown[]>(`/devices/${deviceId}/pending-writes`)).length;
  } catch {
    return 0;
  }
}
