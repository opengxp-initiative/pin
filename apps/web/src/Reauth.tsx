import { useContext, useEffect, useState } from 'react';
import { message, type PinApi } from './api';
import type { FreshProof } from '@pin/core';
import { confirmLabel, confirmWithProvider, providerName, type SignIn } from './oidc';
import { ActingIn } from './useTabBinding';

interface Props {
  api: PinApi;
  /** What is being confirmed. Use the shared `purposes` strings; the server binds the confirmation to exactly this. */
  purpose: string;
  proof: FreshProof | undefined;
  onProof: (proof: FreshProof | undefined) => void;
}

const cache = new WeakMap<PinApi, Promise<SignIn>>();
function signInOf(api: PinApi) {
  if (!cache.has(api)) {
    const pending = api.get<{ signIn: SignIn }>('/me').then(me => me.signIn);
    // A failed lookup is not an answer: the next confirmation asks again instead of falling back to the password field.
    pending.catch(() => cache.delete(api));
    cache.set(api, pending);
  }
  return cache.get(api)!;
}

/**
 * "Confirm it is you" for a sensitive action. Local users type their password; SSO users confirm with their
 * identity provider, which opens a pop-up (browser) or the system browser (Mac app) and returns here.
 */
export function Reauth({ api, purpose, proof, onProof }: Props) {
  const [signIn, setSignIn] = useState<SignIn>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [provider, setProvider] = useState('');
  useEffect(() => {
    let current = true;
    signInOf(api).then(
      value => current && setSignIn(value),
      () => current && setSignIn(undefined),
    );
    return () => void (current = false);
  }, [api]);
  // A confirmation is for this purpose only; a different decision needs its own.
  useEffect(() => {
    if (proof?.kind === 'oidc') onProof(undefined);
    setError('');
  }, [purpose]);
  const [expiresAt, setExpiresAt] = useState(0);
  useEffect(() => {
    if (proof?.kind !== 'oidc') return;
    const timer = setTimeout(() => onProof(undefined), Math.max(0, expiresAt - Date.now()));
    return () => clearTimeout(timer);
  }, [proof, expiresAt]);

  const providers = signIn?.confirmWith ?? [];
  const useProvider = providers.length > 0 && (!signIn?.passwordConfirm || signIn.method === 'oidc');
  const chosen =
    providers.find(p => p.id === provider) ?? providers.find(p => p.id === signIn?.provider) ?? providers[0];

  async function confirm() {
    setBusy(true);
    setError('');
    try {
      const result = await confirmWithProvider(api, purpose, chosen?.id);
      setExpiresAt(result.expiresAt);
      onProof(result.proof);
    } catch (e) {
      setError(message(e));
    } finally {
      setBusy(false);
    }
  }

  if (useProvider && chosen)
    return (
      <div className="reauth">
        <span className="reauth-label">Confirm it is you</span>
        <ActingInLine />
        {proof?.kind === 'oidc' ? (
          <p className="reauth-done" role="status">
            Confirmed with {providerName(chosen)}. Valid for two minutes.
          </p>
        ) : (
          <button type="button" className="secondary" disabled={busy} onClick={() => void confirm()}>
            {busy ? `Waiting for ${providerName(chosen)}…` : confirmLabel(chosen)}
          </button>
        )}
        {providers.length > 1 && proof?.kind !== 'oidc' && (
          <select aria-label="Identity provider" value={chosen.id} onChange={e => setProvider(e.target.value)}>
            {providers.map(p => (
              <option key={p.id} value={p.id}>
                {providerName(p)}
              </option>
            ))}
          </select>
        )}
        {error && (
          <p className="error" role="alert">
            {error}
          </p>
        )}
      </div>
    );
  // One element, as before: callers place it as a single cell of their form grid.
  return (
    <div className="reauth">
      <ActingInLine />
      <label>
        Confirm your password
        <input
          type="password"
          autoComplete="current-password"
          value={proof?.kind === 'password' ? proof.password : ''}
          onChange={e => onProof(e.target.value ? { kind: 'password', password: e.target.value } : undefined)}
        />
      </label>
    </div>
  );
}

/** Every confirmation names where it acts: the workspace this tab works in, and as whom. */
function ActingInLine() {
  const acting = useContext(ActingIn);
  if (!acting) return null;
  return (
    <p className="reauth-scope">
      Acting in <strong>{acting.workspace}</strong> as {acting.person}
    </p>
  );
}
