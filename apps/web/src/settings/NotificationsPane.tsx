import { useEffect, useState } from 'react';
import { message, type PinApi } from '../api';
import { Check, Field, Form } from './Form';

interface Category {
  id: string;
  label: string;
  inApp: boolean;
  email: boolean;
}
interface Settings {
  emailAvailable: boolean;
  emailAddress: string | null;
  categories: Category[];
}

// In-app notices are on by default. Email is opt-in per category, needs an address, and only exists once an
// administrator has enabled a mail provider. Emails carry a title and a link, never content.
export function NotificationsPane({ api }: { api: PinApi }) {
  const [settings, setSettings] = useState<Settings>();
  const [address, setAddress] = useState('');
  const [error, setError] = useState('');
  useEffect(() => {
    api.get<Settings>('/me/notification-settings').then(
      next => {
        setSettings(next);
        setAddress(next.emailAddress ?? '');
      },
      reason => setError(message(reason)),
    );
  }, [api]);

  async function save(body: unknown) {
    setError('');
    try {
      setSettings(await api.put<Settings>('/me/notification-settings', body));
    } catch (reason) {
      setError(message(reason));
    }
  }
  if (!settings) return <p className="caption">{error || 'Loading…'}</p>;
  const toggle = (id: string, field: 'inApp' | 'email', on: boolean) => save({ [field]: { [id]: on } });
  return (
    <Form>
      <Field label="In Pin" help="Shown under the bell in the sidebar.">
        {settings.categories.map(item => (
          <Check key={item.id} checked={item.inApp} onChange={on => void toggle(item.id, 'inApp', on)}>
            {item.label}
          </Check>
        ))}
      </Field>
      <Field
        label="Email"
        help={
          settings.emailAvailable
            ? 'Emails contain a title and a link only, never drafts, documents or model output.'
            : 'Your administrator has not turned on email for this workspace.'
        }
      >
        <input
          type="email"
          aria-label="Email address"
          placeholder="you@example.com"
          value={address}
          disabled={!settings.emailAvailable}
          onChange={event => setAddress(event.target.value)}
          onBlur={() => address !== (settings.emailAddress ?? '') && void save({ emailAddress: address || null })}
        />
        {settings.categories.map(item => (
          <Check key={item.id} checked={item.email} onChange={on => void toggle(item.id, 'email', on)}>
            {item.label}
          </Check>
        ))}
      </Field>
      {error && (
        <Field>
          <p className="error" role="alert">
            {error}
          </p>
        </Field>
      )}
    </Form>
  );
}
