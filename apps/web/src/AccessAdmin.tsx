import { useEffect, useState } from 'react';
import { AdminConfirm } from './AdminConfirm';
import type { AdminChange } from './adminChange';
import { message, type PinApi } from './api';
import type { WorkspaceState } from './useWorkspace';
import './members.css';

interface Access {
  apiKeys: { id: string; name: string; scopes: string[]; expiresAt: number | null }[];
  devices: { id: string; name: string; ownerName: string; createdAt: string }[];
  delegations: { id: string; ownerName: string; clientName: string; scopes: string[]; expiresAt: number }[];
}
interface Row {
  key: string;
  title: string;
  detail: string;
  change: AdminChange;
}

const until = (ms: number | null) => (ms ? `until ${new Date(ms).toLocaleString()}` : 'expired');

/**
 * Standing access in this workspace: API keys, paired Macs and people's API delegations. Each can be revoked at once,
 * with a reason and confirmation; the next request with it is refused on every server.
 */
export function AccessAdmin({ api, state }: { api: PinApi; state: WorkspaceState }) {
  const [access, setAccess] = useState<Access>();
  const [pending, setPending] = useState<AdminChange>();

  async function refresh() {
    try {
      setAccess(await api.get<Access>('/admin/access'));
    } catch (error) {
      state.setError(message(error));
    }
  }
  useEffect(() => void refresh(), [api]);

  const revoke = (path: string, label: string): AdminChange => ({
    method: 'DELETE',
    path,
    label,
    body: {},
    notice: 'Access revoked and recorded in the Trail.',
  });
  const groups: [string, Row[]][] = access
    ? [
        [
          'API keys',
          access.apiKeys.map(k => ({
            key: k.id,
            title: k.name,
            detail: `${k.scopes.join(', ')} · ${until(k.expiresAt)}`,
            change: revoke(`/admin/api-keys/${encodeURIComponent(k.id)}`, `Revoke the API key “${k.name}”`),
          })),
        ],
        [
          'Paired Macs',
          access.devices.map(d => ({
            key: d.id,
            title: d.name,
            detail: `${d.ownerName} · paired ${new Date(d.createdAt).toLocaleDateString()}`,
            change: revoke(
              `/admin/devices/${encodeURIComponent(d.id)}`,
              `Unpair ${d.ownerName}’s Mac “${d.name}”. Its folder grants end too.`,
            ),
          })),
        ],
        [
          'API delegations',
          access.delegations.map(d => ({
            key: d.id,
            title: `${d.ownerName} → ${d.clientName}`,
            detail: `${d.scopes.join(', ')} · ${until(d.expiresAt)}`,
            change: revoke(
              `/admin/delegations/${encodeURIComponent(d.id)}`,
              `Revoke ${d.ownerName}’s delegation to ${d.clientName}`,
            ),
          })),
        ],
      ]
    : [];

  return (
    <section className="section admin-form" aria-label="Access">
      <div className="section-heading">
        <h3>Access</h3>
        <span className="caption">Revoking takes effect on the next request</span>
      </div>
      {pending && (
        <AdminConfirm
          key={`${pending.method} ${pending.path}`}
          api={api}
          state={state}
          change={pending}
          onCancel={() => setPending(undefined)}
          onDone={refresh}
        />
      )}
      {groups.map(([title, rows]) => (
        <fieldset key={title}>
          <legend>{title}</legend>
          {rows.length ? (
            <ul className="member-list">
              {rows.map(row => (
                <li key={row.key}>
                  <span className="member-name">
                    <strong>{row.title}</strong>
                    <small>{row.detail}</small>
                  </span>
                  <span className="member-action">
                    <button
                      type="button"
                      className="text-button"
                      disabled={state.busy}
                      onClick={() => setPending(row.change)}
                    >
                      Revoke
                    </button>
                  </span>
                </li>
              ))}
            </ul>
          ) : (
            <p className="caption">None active.</p>
          )}
        </fieldset>
      ))}
    </section>
  );
}
