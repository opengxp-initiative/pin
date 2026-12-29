import { useEffect, useState } from 'react';
import { AdminConfirm } from './AdminConfirm';
import type { AdminChange } from './adminChange';
import type { PinApi } from './api';
import { scopeLabel } from './console/labels';
import { Json } from './ui';
import type { WorkspaceState } from './useWorkspace';
import './console/policy/policy.css';
import './members.css';

const scopeChoices = [
  'runs:read',
  'runs:write',
  'sources:write',
  'proposals:write',
  'commands:execute',
  'evidence:read',
];

interface Key {
  id: string;
  name: string;
  scopes: string[];
  expiresAt: number | null;
}

const expiry = (ms: number | null) => (ms ? `expires ${new Date(ms).toLocaleDateString()}` : 'expired');

// A scoped API identity for an integration: an independent caller, not a person.
export function ApiKeys({ api, state }: { api: PinApi; state: WorkspaceState }) {
  const [pending, setPending] = useState<AdminChange>();
  const [keys, setKeys] = useState<Key[]>();
  const [name, setName] = useState('');
  const [scopes, setScopes] = useState(['runs:read', 'runs:write', 'evidence:read']);
  const [key, setKey] = useState<unknown>();
  const load = () =>
    api
      .get<{ apiKeys: Key[] }>('/admin/access')
      .then(access => setKeys(access.apiKeys))
      .catch(() => setKeys(undefined));
  useEffect(() => void load(), [api]);
  const missing = !name.trim() ? 'Enter a name' : !scopes.length ? 'Pick at least one scope' : '';

  function createKey(event: React.FormEvent) {
    event.preventDefault();
    setPending({
      method: 'POST',
      path: '/api-keys',
      label: `Create API key "${name}"`,
      body: { name, scopes },
      notice: 'Scoped API identity created. Save its key securely; it is only shown here.',
      onSaved: result => {
        setKey(result);
        setName('');
        void load();
      },
    });
  }
  const revoke = (item: Key): AdminChange => ({
    method: 'DELETE',
    path: `/admin/api-keys/${encodeURIComponent(item.id)}`,
    label: `Revoke the API key “${item.name}”`,
    body: {},
    notice: 'API key revoked and recorded in the Trail.',
  });
  return (
    <>
      <section className="section admin-form" aria-label="Existing API keys">
        <div className="section-heading">
          <h3>Active keys</h3>
          <span className="caption">Revoking takes effect on the next request</span>
        </div>
        <p className="caption">
          When you need this: for a script or another system that calls Pin on its own. A person who signs in does not
          need a key.
        </p>
        {keys === undefined ? (
          <p className="caption">The list of keys could not be loaded.</p>
        ) : keys.length ? (
          <ul className="member-list">
            {keys.map(item => (
              <li key={item.id}>
                <span className="member-name">
                  <strong>{item.name}</strong>
                  <small>
                    {item.scopes.map(scopeLabel).join(', ')} · {expiry(item.expiresAt)}
                  </small>
                </span>
                <span className="member-action">
                  <button
                    type="button"
                    className="text-button"
                    disabled={state.busy}
                    onClick={() => setPending(revoke(item))}
                  >
                    Revoke
                  </button>
                </span>
              </li>
            ))}
          </ul>
        ) : (
          <p className="caption">No API keys. Create one below for an integration that calls Pin.</p>
        )}
      </section>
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
      <form className="section admin-form" onSubmit={createKey}>
        <div className="section-heading">
          <h3>Create a key</h3>
          <span className="caption">An independent caller, not a person</span>
        </div>
        <label>
          Name
          <input value={name} onChange={e => setName(e.target.value)} placeholder="Integration client" required />
        </label>
        <fieldset>
          <legend>What the key may do</legend>
          <div className="option-list">
            {scopeChoices.map(scope => (
              <label key={scope}>
                <input
                  type="checkbox"
                  checked={scopes.includes(scope)}
                  onChange={() =>
                    setScopes(current =>
                      current.includes(scope) ? current.filter(item => item !== scope) : [...current, scope],
                    )
                  }
                />
                <span>{scopeLabel(scope)}</span>
                <span className="option-id">{scope}</span>
              </label>
            ))}
          </div>
        </fieldset>
        <div className="policy-save">
          <button className="primary" disabled={state.busy || !!missing}>
            Create key…
          </button>
          {missing && <span className="caption">{missing}.</span>}
        </div>
        {key != null && (
          <div className="key-result">
            <p className="callout">
              This credential grants the selected scopes. Store it securely and close this view when finished.
            </p>
            <Json value={key} />
            <button type="button" className="secondary" onClick={() => setKey(undefined)}>
              Hide credential
            </button>
          </div>
        )}
      </form>
    </>
  );
}
