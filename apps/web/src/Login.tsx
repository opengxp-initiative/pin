import { useEffect, useState } from 'react';
import { message, PinApi } from './api';
import type { SignedIn, SignInGate } from './useSession';
import { Icon } from './ui';
import { LoginIntro } from './LoginIntro';
import { ServerLine } from './server/ServerLine';
import type { ServerConfig } from './server/serverConfig';
import { finishWebSignIn, signInLabel, signInWith, type AuthProviders, type SignInProvider } from './oidc';
interface Props {
  onLogin: (result: SignedIn, base: string) => void;
  // A notice to show, and whether this is the lock screen after inactivity.
  gate?: SignInGate;
  // The Mac app: the server native holds. The browser build signs in to its own origin (or a typed development URL).
  server?: ServerConfig;
}

export function Login({ onLogin, gate, server }: Props) {
  const notice = gate?.notice;
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [base, setBase] = useState(localStorage.getItem('pin-service') || '');
  const serviceBase = server?.url ? server.url.replace(/\/api\/v1$/, '') : base;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [auth, setAuth] = useState<AuthProviders>();
  const invite = new URLSearchParams(window.location.search).get('pin_invite');
  // Back from the identity provider in this tab: trade the one-time code for a session.
  useEffect(() => {
    finishWebSignIn(serviceBase).then(
      result => {
        if (!result) return;
        if ('error' in result) setError(result.error);
        else onLogin(result, serviceBase);
      },
      error => setError(message(error)),
    );
  }, []);
  useEffect(() => {
    const query = server?.workspaceHint ? `?workspace=${encodeURIComponent(server.workspaceHint)}` : '';
    new PinApi('', serviceBase).get<AuthProviders>(`/auth/providers${query}`).then(setAuth, () => setAuth(undefined));
  }, [serviceBase, server?.workspaceHint]);
  async function continueWith(provider: SignInProvider) {
    setBusy(true);
    setError('');
    try {
      const session = await signInWith(serviceBase, provider, { workspace: server?.workspaceHint, invite });
      if (session) onLogin(session, serviceBase);
    } catch (error) {
      setError(message(error));
    } finally {
      setBusy(false);
    }
  }
  async function submit(event: React.FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError('');
    try {
      const result = await new PinApi('', serviceBase).post<SignedIn>('/auth/login', { username, password });
      onLogin(result, serviceBase);
    } catch (error) {
      setError(message(error));
    } finally {
      setBusy(false);
    }
  }
  const passwordOpen = !auth || auth.passwordSignIn;
  const credentialFields = (
    <>
      <label>
        Username
        <input autoComplete="username" value={username} onChange={e => setUsername(e.target.value)} required />
      </label>
      <label>
        Password
        <input
          type="password"
          autoComplete="current-password"
          value={password}
          onChange={e => setPassword(e.target.value)}
          required
        />
      </label>
      <button className="primary" disabled={busy}>
        {busy ? 'Signing in…' : 'Sign in'}
        <Icon name="arrow" size={18} />
      </button>
    </>
  );
  return (
    <div className="login-page">
      <LoginIntro />
      <main className="login-form">
        <form onSubmit={submit}>
          <span className="eyebrow">Your organization’s workspace</span>
          <h2>{gate?.locked ? 'Pin is locked' : 'Welcome to Pin'}</h2>
          <p>
            {gate?.locked ? 'Sign in again to continue where you left off.' : 'Sign in with your organization account.'}
          </p>
          {server && <ServerLine config={server} />}
          {notice && (
            <div className="notice" role="status">
              {notice}
            </div>
          )}
          {gate?.providerLogoutUrl && (
            <p className="caption">
              You are signed out of Pin. <a href={gate.providerLogoutUrl}>Also sign out of your organization account</a>
            </p>
          )}
          {!!auth?.providers.length && (
            <div className="sso-buttons">
              {auth.providers.map(provider => (
                <button
                  key={provider.id}
                  type="button"
                  className="secondary"
                  disabled={busy}
                  onClick={() => void continueWith(provider)}
                >
                  {signInLabel(provider)}
                </button>
              ))}
              {auth.passwordSignIn && <span className="sso-or">or sign in with a local account</span>}
            </div>
          )}
          {passwordOpen
            ? credentialFields
            : auth?.breakGlassSignIn && (
                <details>
                  <summary>Local administrator sign-in</summary>
                  {credentialFields}
                </details>
              )}
          {!server && (
            <details>
              <summary>Service connection</summary>
              <label>
                Service URL
                <input placeholder="Same origin" type="url" value={base} onChange={e => setBase(e.target.value)} />
              </label>
              <p className="caption">Only needed when the API is on another address than this page.</p>
            </details>
          )}
          {error && (
            <div className="error" role="alert">
              {error}
            </div>
          )}
          <p className="caption">Use synthetic material in this demo workspace.</p>
        </form>
      </main>
    </div>
  );
}
