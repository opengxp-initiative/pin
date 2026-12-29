import { PinApi, native, nativeAvailable, type Actor, type SessionInfo } from './api';
import type { FreshProof } from '@pin/core';

export interface SignInProvider {
  id: string;
  name: string;
  preset: 'entra' | 'google' | 'oidc';
}
export interface AuthProviders {
  workspace?: string;
  providers: SignInProvider[];
  passwordSignIn: boolean;
  breakGlassSignIn?: boolean;
}
export interface SignIn {
  method: 'password' | 'oidc';
  provider: string | null;
  email: string | null;
  passwordConfirm: boolean;
  confirmWith: SignInProvider[];
}
// A browser sign-in gets no token (the session is an HttpOnly cookie); the Mac app gets one; step-up gets a ticket.
type Redeemed = { token?: string; actor?: Actor; session?: SessionInfo; ticket?: string; expiresAt?: string };
type Callback = { code?: string; error?: string };

const verifierKey = 'pin-oidc-verifier';
const popupMessage = 'pin-oidc-callback';
export const desktopCallbackEvent = 'pin://auth-callback';
const brand = { entra: 'Microsoft', google: 'Google', oidc: '' };

export const providerName = (p: SignInProvider) => brand[p.preset] || p.name;
export const signInLabel = (p: SignInProvider) => `Continue with ${providerName(p)}`;
export const confirmLabel = (p: SignInProvider) => `Confirm with ${providerName(p)}`;

async function pkce() {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const verifier = base64url(bytes);
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
  return { verifier, challenge: base64url(hash) };
}
const base64url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/, '');

const redeem = (base: string, code: string, verifier: string) =>
  new PinApi('', base).post<Redeemed>('/auth/oidc/redeem', { code, verifier });

/**
 * Starts a provider sign-in. Browsers leave for the provider and come back to this page with a one-time code;
 * the Mac app uses the system browser and receives the code through the pin:// URL scheme (RFC 8252).
 * Returns a session when the code was redeemed here (the Mac app), otherwise navigates away.
 */
export async function signInWith(
  base: string,
  provider: SignInProvider,
  options: { workspace?: string | null; invite?: string | null } = {},
): Promise<Redeemed | undefined> {
  const { verifier, challenge } = await pkce();
  const query = new URLSearchParams({
    provider: provider.id,
    client: nativeAvailable ? 'desktop' : 'web',
    challenge,
  });
  if (options.workspace) query.set('workspace', options.workspace);
  if (options.invite) query.set('invite', options.invite);
  const url = `${base || window.location.origin}/api/v1/auth/oidc/start?${query}`;
  if (!nativeAvailable) {
    sessionStorage.setItem(verifierKey, verifier);
    window.location.assign(url);
    return undefined;
  }
  const result = await viaSystemBrowser(url);
  return redeem(base, result, verifier);
}

/** Completes a web sign-in on return from the provider. `undefined` when this page load is not a return. */
export async function finishWebSignIn(base: string): Promise<Redeemed | { error: string } | undefined> {
  const params = new URLSearchParams(window.location.search);
  const code = params.get('pin_code');
  const error = params.get('pin_error');
  if (!code && !error) return undefined;
  const verifier = sessionStorage.getItem(verifierKey);
  sessionStorage.removeItem(verifierKey);
  for (const key of ['pin_code', 'pin_error', 'pin_flow', 'pin_popup']) params.delete(key);
  const rest = params.toString();
  window.history.replaceState(null, '', window.location.pathname + (rest ? `?${rest}` : ''));
  if (error) return { error };
  if (!verifier) return { error: 'Sign-in could not be completed in this browser tab. Start again.' };
  return redeem(base, code!, verifier);
}

/** A step-up confirmation: a fresh sign-in at the provider, redeemed into a one-time ticket for one purpose. */
export async function confirmWithProvider(
  api: PinApi,
  purpose: string,
  providerId?: string,
): Promise<{ proof: FreshProof; expiresAt: number }> {
  const { verifier, challenge } = await pkce();
  // Opened before the request so the browser treats it as a click, not a blocked pop-up.
  const popup = nativeAvailable ? null : window.open('', 'pin-confirm', 'popup,width=520,height=720');
  try {
    const start = await api.post<{ url: string }>('/auth/step-up/start', {
      purpose,
      challenge,
      client: nativeAvailable ? 'desktop' : 'web',
      popup: !nativeAvailable,
      provider: providerId,
    });
    const code = nativeAvailable ? await viaSystemBrowser(start.url) : await viaPopup(popup, start.url);
    const redeemed = await redeem(api.base, code, verifier);
    return { proof: { kind: 'oidc', ticket: redeemed.ticket! }, expiresAt: Date.parse(redeemed.expiresAt!) };
  } finally {
    popup?.close();
  }
}

/** Mac app: open the provider's page in the user's browser and wait for the pin:// callback. */
async function viaSystemBrowser(url: string): Promise<string> {
  const { listen } = await import('@tauri-apps/api/event');
  let stop = () => {};
  const arrived = new Promise<Callback>(resolve => {
    void listen<Callback>(desktopCallbackEvent, event => resolve(event.payload)).then(off => (stop = off));
  });
  try {
    await native('open_system_browser', { url });
    const result = await Promise.race([arrived, timeout(5 * 60_000)]);
    return codeOf(result);
  } finally {
    stop();
  }
}

function viaPopup(popup: Window | null, url: string): Promise<string> {
  if (!popup) return Promise.reject(new Error('Allow pop-ups for Pin, then confirm again.'));
  popup.location.href = url;
  return new Promise((resolve, reject) => {
    const finish = (settle: () => void) => {
      window.removeEventListener('message', onMessage);
      clearInterval(watch);
      settle();
    };
    const onMessage = (event: MessageEvent) => {
      if (event.origin !== window.location.origin || event.source !== popup || event.data?.type !== popupMessage)
        return;
      finish(() => {
        try {
          resolve(codeOf(event.data.result));
        } catch (error) {
          reject(error);
        }
      });
    };
    const watch = setInterval(() => {
      if (popup.closed) finish(() => reject(new Error('Confirmation was cancelled.')));
    }, 500);
    window.addEventListener('message', onMessage);
  });
}

const codeOf = (result: Callback) => {
  if (result.code) return result.code;
  throw new Error(result.error || 'Confirmation failed.');
};
const timeout = (ms: number) =>
  new Promise<Callback>(resolve => setTimeout(() => resolve({ error: 'Confirmation took too long.' }), ms));

/** In the pop-up the provider returned to: hand the result to the page that opened it. True when handled. */
export function relayPopupResult(): boolean {
  const params = new URLSearchParams(window.location.search);
  if (!params.has('pin_popup') || !window.opener) return false;
  const result: Callback = { code: params.get('pin_code') ?? undefined, error: params.get('pin_error') ?? undefined };
  window.opener.postMessage({ type: popupMessage, result }, window.location.origin);
  window.close();
  return true;
}
