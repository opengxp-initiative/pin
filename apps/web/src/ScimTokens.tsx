import { useEffect, useState } from 'react';
import { message, type PinApi } from './api';
import type { WorkspaceState } from './useWorkspace';
import { Status, time } from './ui';
import { AdminConfirm } from './AdminConfirm';
import type { AdminChange } from './adminChange';
import { createTokenChange, orderTokens, revokeTokenChange, validTokenName, type ScimToken } from './identity';

interface ProviderChoice {
  id: string;
  name?: string;
  enabled?: boolean;
  deleted?: boolean;
}

/** Bearer tokens for an identity provider's SCIM client. The token is shown once, at creation, and never again. */
export function ScimTokens({ api, state }: { api: PinApi; state: WorkspaceState }) {
  const [tokens, setTokens] = useState<ScimToken[]>([]);
  const [providers, setProviders] = useState<ProviderChoice[]>([]);
  const [name, setName] = useState('');
  const [providerId, setProviderId] = useState('');
  const [pending, setPending] = useState<AdminChange>();
  const [issued, setIssued] = useState<{ name: string; token: string }>();
  const [copied, setCopied] = useState(false);

  async function load() {
    try {
      setTokens(await api.get<ScimToken[]>('/identity/scim-tokens'));
      setProviders((await api.get<ProviderChoice[]>('/identity/providers')).filter(p => !p.deleted));
    } catch (error) {
      state.setError(message(error));
    }
  }
  useEffect(() => void load(), [api]);

  const nameOk = validTokenName(name);
  function create(event: React.FormEvent) {
    event.preventDefault();
    if (!nameOk) return;
    setPending(
      createTokenChange(name, providerId, result => {
        setIssued({ name, token: (result as { token: string }).token });
        setCopied(false);
        setName('');
      }),
    );
  }
  async function copy() {
    if (!issued) return;
    try {
      await navigator.clipboard.writeText(issued.token);
      setCopied(true);
    } catch {
      state.setError('Copying was blocked. Select the token and copy it by hand.');
    }
  }

  return (
    <>
      <form className="section admin-form" onSubmit={create} aria-label="SCIM tokens">
        <div className="section-heading">
          <h3>SCIM provisioning tokens</h3>
        </div>
        <p className="caption">
          When you need this: to have your identity provider, such as Entra or Okta, add and remove people automatically
          instead of by hand.
        </p>
        <p className="caption">
          Your identity provider uses a token to create, update and deactivate people. A token opens provisioning only,
          never Pin itself. It is shown once when created; Pin keeps only a digest.
        </p>
        <div className="form-grid">
          <label>
            Client name
            <input
              value={name}
              onChange={e => setName(e.target.value.toLowerCase())}
              placeholder="entra"
              aria-invalid={!!name && !nameOk}
              required
            />
            <span className="caption">Lowercase letters, digits and hyphens, such as entra or okta.</span>
          </label>
          <label>
            Sign-in provider (optional)
            <select value={providerId} onChange={e => setProviderId(e.target.value)}>
              <option value="">None</option>
              {providers.map(p => (
                <option key={p.id} value={p.id}>
                  {p.name ?? p.id}
                </option>
              ))}
            </select>
            <span className="caption">Its people then link to their SCIM record when they sign in.</span>
          </label>
        </div>
        <button className="primary" disabled={state.busy || !nameOk}>
          Create token…
        </button>
        {!nameOk && <span className="caption">Enter a client name in lowercase letters, digits and hyphens.</span>}
        {issued && (
          <div className="admin-confirm" role="group" aria-label="New SCIM token">
            <strong>Token for {issued.name}</strong>
            <p className="caption">
              Copy it into your identity provider now. It cannot be shown again; if it is lost, revoke it and create a
              new one.
            </p>
            <code className="mono" style={{ wordBreak: 'break-all' }}>
              {issued.token}
            </code>
            <div className="button-row">
              <button type="button" className="secondary" onClick={() => void copy()}>
                {copied ? 'Copied' : 'Copy token'}
              </button>
              <button type="button" className="text-button" onClick={() => setIssued(undefined)}>
                Hide token
              </button>
            </div>
          </div>
        )}
        {tokens.length === 0 ? (
          <p className="caption">No tokens yet. Create one above, then paste it into your identity provider.</p>
        ) : (
          <ul>
            {orderTokens(tokens).map(token => (
              <li key={token.id}>
                <strong>{token.name}</strong> <Status value={token.revoked ? 'revoked' : 'active'} /> · created{' '}
                {time(token.createdAt)} by {token.createdBy}
                {token.providerId && <> · provider {token.providerId}</>}
                {token.revoked && token.revokedAt && <> · revoked {time(token.revokedAt)}</>}
                {!token.revoked && (
                  <>
                    {' '}
                    <button
                      type="button"
                      className="text-button"
                      disabled={state.busy}
                      onClick={() => setPending(revokeTokenChange(token))}
                    >
                      Revoke…
                    </button>
                  </>
                )}
              </li>
            ))}
          </ul>
        )}
      </form>
      {pending && (
        <AdminConfirm
          key={`${pending.method} ${pending.path}`}
          api={api}
          state={state}
          change={pending}
          onCancel={() => setPending(undefined)}
          onDone={load}
        />
      )}
    </>
  );
}
