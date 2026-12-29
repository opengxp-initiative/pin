import { useEffect, useState } from 'react';
import type { IdentityProvider } from '@pin/sdk/types';
import { AdminConfirm } from '../AdminConfirm';
import type { AdminChange } from '../adminChange';
import { ModalBackdrop } from '../modal';
import { message } from '../api';
import type { PageProps } from './pages';
import { providerPath, providerChange, removeProvider, providerLabels, providerRoles } from './providerChange';

export function OidcProvidersPage({ api, state }: PageProps) {
  const canEdit = state.profile?.actor.role === 'admin';
  const [providers, setProviders] = useState<IdentityProvider[]>();
  const [editing, setEditing] = useState<IdentityProvider | 'new'>();
  const [pending, setPending] = useState<AdminChange>();
  const [error, setError] = useState('');
  async function load() {
    try {
      const data = await api.get<IdentityProvider[]>(providerPath);
      setProviders(data.filter(p => !p.deleted));
      setError('');
    } catch (e) {
      setError(message(e));
      setProviders(undefined);
    }
  }
  useEffect(() => void load(), [api]);
  return (
    <section className="section admin-form" aria-label="Sign-in providers">
      <div className="section-heading">
        <h3>Sign-in providers</h3>
        {canEdit ? (
          <button className="secondary" disabled={!providers || !!editing} onClick={() => setEditing('new')}>
            Add provider
          </button>
        ) : (
          <span className="caption">Only full administrators can change providers.</span>
        )}
      </div>
      {error && (
        <p role="alert" className="error">
          {error}{' '}
          <button className="text-button" onClick={() => void load()}>
            Reload providers
          </button>
        </p>
      )}
      {providers?.length === 0 && (
        <p className="caption">Connect your company identity provider to enable single sign-on.</p>
      )}
      {providers?.map(p => (
        <div className="section-heading" key={p.id}>
          <div>
            <strong>{p.name}</strong>
            <div className="caption">
              {providerLabels[p.preset]} · {p.enabled ? 'Enabled' : 'Disabled'} · v{p.version}
            </div>
          </div>
          {canEdit && (
            <div className="button-row">
              <button className="secondary" disabled={!!editing} onClick={() => setEditing(p)}>
                Edit
              </button>
              <button className="text-button" disabled={!!editing} onClick={() => setPending(removeProvider(p))}>
                Remove
              </button>
            </div>
          )}
        </div>
      ))}
      {canEdit && editing && (
        <ProviderEditor
          current={editing === 'new' ? undefined : editing}
          cancel={() => setEditing(undefined)}
          save={setPending}
        />
      )}
      {canEdit && pending && (
        <ModalBackdrop className="provider-backdrop" onDismiss={state.busy ? undefined : () => setPending(undefined)}>
          <div className="provider-confirm" role="dialog" aria-modal="true" aria-label="Confirm provider change">
            <AdminConfirm
              api={api}
              state={state}
              change={pending}
              onCancel={() => setPending(undefined)}
              onDone={async () => {
                setEditing(undefined);
                await load();
              }}
            />
            {state.error && (
              <p className="error" role="alert">
                {state.error}
              </p>
            )}
          </div>
        </ModalBackdrop>
      )}
    </section>
  );
}

function ProviderEditor({
  current,
  cancel,
  save,
}: {
  current?: IdentityProvider;
  cancel: () => void;
  save: (change: AdminChange) => void;
}) {
  const [preset, setPreset] = useState(current?.preset ?? 'entra');
  const [problem, setProblem] = useState('');
  const [groups, setGroups] = useState(() =>
    Object.entries(current?.groupRoles ?? {}).map(([group, role]) => ({ group, role: String(role) })),
  );
  return (
    <form
      className="admin-form"
      aria-label="Provider details"
      autoComplete="off"
      onSubmit={event => {
        event.preventDefault();
        try {
          save(providerChange(new FormData(event.currentTarget), current));
          setProblem('');
        } catch (e) {
          setProblem(message(e));
        }
      }}
    >
      <div className="form-grid">
        <label>
          Provider type
          <select name="preset" value={preset} onChange={e => setPreset(e.target.value as IdentityProvider['preset'])}>
            {Object.entries(providerLabels).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </label>
        <label>
          Provider ID
          <input
            name="id"
            required
            readOnly={!!current}
            defaultValue={current?.id}
            pattern="[a-z][a-z0-9\-]{1,39}"
            placeholder="company-sso"
          />
        </label>
        <label>
          Display name
          <input name="name" required maxLength={60} defaultValue={current?.name} />
        </label>
        {preset === 'entra' && (
          <>
            <label>
              Entra tenant
              <input name="tenant" required defaultValue={current?.tenant} placeholder="Tenant ID or domain" />
            </label>
            <label>
              Allowed tenant IDs
              <input
                name="tenants"
                defaultValue={current?.allowedTenants?.join(', ')}
                placeholder="For multi-tenant sign-in"
              />
            </label>
          </>
        )}
        {preset === 'google' && (
          <label>
            Workspace domain
            <input name="hd" defaultValue={current?.hd} placeholder="example.org" />
          </label>
        )}
        {preset === 'oidc' && (
          <label>
            Issuer URL
            <input
              required
              type="url"
              name="issuer"
              defaultValue={current?.preset === 'oidc' ? current.issuer : ''}
              placeholder="https://login.example.org"
            />
          </label>
        )}
        <label>
          Client ID
          <input name="clientId" required maxLength={300} defaultValue={current?.clientId} />
        </label>
        <label>
          Server credential name
          <input
            name="credentialRef"
            required
            maxLength={40}
            defaultValue={current?.credentialRef}
            placeholder="company-oidc"
          />
          <span className="caption">Use the reference configured by your operator. Keep secrets on the server.</span>
        </label>
        <label>
          Client authentication
          <select name="method" defaultValue={current?.authMethod}>
            <option value="client_secret">Server-held secret</option>
            <option value="private_key_jwt">Signed JWT</option>
          </select>
        </label>
        <label>
          Account creation
          <select name="provisioning" defaultValue={current?.provisioning}>
            <option value="invite">Invitation required</option>
            <option value="jit">On first sign-in</option>
          </select>
        </label>
        <label>
          Allowed email domains
          <input
            name="domains"
            defaultValue={current?.allowedDomains?.join(', ')}
            placeholder="example.org, example.net"
          />
        </label>
        <label>
          Group claim
          <input name="claim" defaultValue={current?.groupClaim} placeholder="Provider default" />
        </label>
      </div>
      <fieldset>
        <legend>Groups that grant additional roles</legend>
        {groups.map(({ group, role }, i) => (
          <div className="button-row" key={i}>
            <label>
              Group
              <input
                name="group"
                required
                value={group}
                onChange={e => setGroups(groups.map((g, j) => (j === i ? { ...g, group: e.target.value } : g)))}
              />
            </label>
            <label>
              Role
              <select
                name="role"
                value={role}
                onChange={e => setGroups(groups.map((g, j) => (j === i ? { ...g, role: e.target.value } : g)))}
              >
                {providerRoles.map(r => (
                  <option key={r}>{r}</option>
                ))}
              </select>
            </label>
            <button type="button" className="text-button" onClick={() => setGroups(groups.filter((_, j) => j !== i))}>
              Remove mapping
            </button>
          </div>
        ))}
        <button
          type="button"
          className="secondary"
          onClick={() => setGroups([...groups, { group: '', role: 'reviewer' }])}
        >
          Add a group mapping
        </button>
      </fieldset>
      <label>
        <input type="checkbox" name="enabled" defaultChecked={current?.enabled ?? false} /> Enable sign-in through this
        provider
      </label>
      {problem && (
        <p className="error" role="alert">
          {problem}
        </p>
      )}
      <div className="button-row">
        <button className="primary">Review changes…</button>
        <button type="button" className="text-button" onClick={cancel}>
          Cancel
        </button>
      </div>
    </form>
  );
}
