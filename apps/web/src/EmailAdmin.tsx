import { useEffect, useState } from 'react';
import { message, type PinApi } from './api';
import type { WorkspaceState } from './useWorkspace';
import { StatusBadge } from './console/StatusBadge';
import { AdminConfirm } from './AdminConfirm';
import type { AdminChange } from './adminChange';

interface Provider {
  kind: 'smtp' | 'ses';
  host: string;
  port: number;
  security: 'starttls' | 'tls' | 'none';
  region: string | null;
  username: string;
  credentialRef: string;
  secretVariable: string;
  secretConfigured: boolean;
  from: string;
  publicUrl: string;
  allowedRecipientDomains: string[];
  enabled: boolean;
  tested: boolean;
}
interface EmailView {
  allowedHosts: string[];
  provider?: Provider;
}
interface Delivery {
  id: string;
  category: string;
  status: string;
  attempts: number;
  error: string | null;
  createdAt: string;
}
const blank = {
  kind: 'smtp',
  host: '',
  port: 587,
  security: 'starttls',
  region: '',
  username: '',
  credentialRef: '',
  from: '',
  publicUrl: window.location.origin,
  domains: '',
};

// Email is off until a test message has been sent with the current settings. The password is never entered here:
// the server reads it from the secret file named below.
export function EmailAdmin({ api, state }: { api: PinApi; state: WorkspaceState }) {
  const [view, setView] = useState<EmailView>();
  const [deliveries, setDeliveries] = useState<Delivery[]>([]);
  const [form, setForm] = useState(blank);
  const [to, setTo] = useState('');
  const [pending, setPending] = useState<AdminChange>();
  const ready = !state.busy;
  const provider = view?.provider;

  async function refresh() {
    try {
      const next = await api.get<EmailView>('/admin/email');
      setView(next);
      setDeliveries(await api.get<Delivery[]>('/admin/email/deliveries'));
      const p = next.provider;
      if (p)
        setForm({
          kind: p.kind,
          host: p.host,
          port: p.port,
          security: p.security,
          region: p.region ?? '',
          username: p.username,
          credentialRef: p.credentialRef,
          from: p.from,
          publicUrl: p.publicUrl,
          domains: p.allowedRecipientDomains.join(', '),
        });
    } catch (error) {
      state.setError(message(error));
    }
  }
  useEffect(() => void refresh(), [api]);
  const set = (field: keyof typeof blank) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) => {
    setForm({ ...form, [field]: field === 'port' ? Number(e.target.value) : e.target.value });
    // A pending confirmation holds a snapshot of the form: an edit withdraws it.
    setPending(undefined);
  };
  const save = (event: React.FormEvent) => {
    event.preventDefault();
    const { domains, host, port, security, region, ...rest } = form;
    setPending({
      method: 'PUT',
      path: '/admin/email',
      label: 'Save email settings',
      body: {
        ...rest,
        ...(form.kind === 'ses' ? { region } : { host, port, security }),
        allowedRecipientDomains: domains
          .split(',')
          .map(d => d.trim())
          .filter(Boolean),
      },
      notice: 'Email settings saved. Email stays off until a test message succeeds.',
    });
  };

  return (
    <>
      <form className="section admin-form" onSubmit={save} aria-label="Email notifications">
        <div className="section-heading">
          <h3>Email notifications</h3>
          <span className="caption">{provider?.enabled ? 'On' : 'Off'}</span>
        </div>
        <p className="caption">
          When you need this: to send people a notice, such as a review waiting for them, by email as well as in the
          app. Pin works without it.
        </p>
        <p className="caption">
          Emails carry a title and a link only, never drafts, documents or model output. People opt in per category in
          Settings. The mail server must be allowlisted on the server
          {view?.allowedHosts.length ? ` (${view.allowedHosts.join(', ')})` : ' (none is configured yet)'}.
        </p>
        <div className="form-grid">
          <label>
            Provider
            <select value={form.kind} onChange={set('kind')}>
              <option value="smtp">SMTP</option>
              <option value="ses">Amazon SES (SMTP interface)</option>
            </select>
          </label>
          {form.kind === 'smtp' ? (
            <>
              <label>
                Host
                <input value={form.host} onChange={set('host')} required />
              </label>
              <label>
                Port
                <input type="number" value={form.port} onChange={set('port')} required />
              </label>
              <label>
                Connection
                <select value={form.security} onChange={set('security')}>
                  <option value="starttls">STARTTLS</option>
                  <option value="tls">TLS</option>
                  <option value="none">None (loopback relay only)</option>
                </select>
              </label>
            </>
          ) : (
            <label>
              AWS region
              <input value={form.region} onChange={set('region')} placeholder="eu-west-1" required />
            </label>
          )}
          <label>
            Username
            <input value={form.username} onChange={set('username')} required />
          </label>
          <label>
            Secret name
            <input value={form.credentialRef} onChange={set('credentialRef')} placeholder="mail-smtp" required />
          </label>
          <label>
            From address
            <input type="email" value={form.from} onChange={set('from')} required />
          </label>
          <label>
            Link base (public Pin address)
            <input type="url" value={form.publicUrl} onChange={set('publicUrl')} required />
          </label>
          <label>
            Allowed recipient domains (optional)
            <input value={form.domains} onChange={set('domains')} placeholder="example.com" />
          </label>
        </div>
        <p className="caption">
          The password is never entered or shown here. Put it in the server secret file referenced by{' '}
          <code>PIN_CREDENTIAL_FILE_{(form.credentialRef || 'NAME').toUpperCase().replaceAll('-', '_')}</code>.
          {provider &&
            (provider.secretConfigured
              ? ' That secret is configured.'
              : ' That secret is not configured on the server.')}
        </p>
        <button className="primary" disabled={!ready}>
          Save email settings…
        </button>
        {!ready && <span className="caption">Wait for the current change to finish.</span>}
        {provider && (
          <fieldset>
            <legend>Test and enable</legend>
            <div className="form-grid">
              <input
                type="email"
                value={to}
                onChange={e => setTo(e.target.value)}
                placeholder="Send a test message to"
                aria-label="Test recipient"
              />
              <button
                type="button"
                className="secondary"
                disabled={!ready || !to}
                onClick={() =>
                  setPending({
                    method: 'POST',
                    path: '/admin/email/test',
                    label: `Send a test message to ${to}`,
                    body: { to },
                    notice: 'Test message sent.',
                  })
                }
              >
                Send test message
              </button>
            </div>
            {!to && <span className="caption">Enter a recipient to send a test message.</span>}
            <label className="checkbox-line">
              <input
                type="checkbox"
                checked={provider.enabled}
                disabled={!ready || (!provider.tested && !provider.enabled)}
                onChange={e =>
                  setPending({
                    method: 'POST',
                    path: '/admin/email/enabled',
                    label: e.target.checked ? 'Turn email notifications on' : 'Turn email notifications off',
                    body: { enabled: e.target.checked },
                    notice: e.target.checked ? 'Email notifications are on.' : 'Email notifications are off.',
                  })
                }
              />{' '}
              Send email notifications
            </label>
            {!provider.tested && !provider.enabled && (
              <span className="caption">Send a successful test message first; then you can turn email on.</span>
            )}
          </fieldset>
        )}
        {deliveries.length === 0 && provider && (
          <p className="caption">No email has been sent yet. Send a test message to check the setup.</p>
        )}
        {!provider && <p className="caption">Email is not set up. Fill in the mail server above and save to begin.</p>}
        {deliveries.length > 0 && (
          <ul>
            {deliveries.slice(0, 10).map(item => (
              <li key={item.id}>
                {new Date(item.createdAt).toLocaleString()} · {item.category} <StatusBadge value={item.status} /> ·{' '}
                {item.attempts} {item.attempts === 1 ? 'attempt' : 'attempts'}
                {item.error && <> · {item.error}</>}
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
          onDone={refresh}
        />
      )}
    </>
  );
}
