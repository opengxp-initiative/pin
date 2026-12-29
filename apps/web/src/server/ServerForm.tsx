import { useState, type FormEvent, type ReactNode } from 'react';
import { Icon } from '../ui';
import { useConnect } from './serverConfig';

interface Props {
  initial?: string;
  submitLabel: string;
  onConnected: () => void;
  /** Extra action beside the submit button (Cancel in the sheet). */
  secondary?: ReactNode;
  /** A one-click server, e.g. this Mac for local development. */
  shortcut?: { label: string; url: string };
}

// One address field with an inline status line. Connecting runs native validation and the /health check.
export function ServerForm({ initial = '', submitLabel, onConnected, secondary, shortcut }: Props) {
  const [value, setValue] = useState(initial);
  const { check, connect, reset } = useConnect();
  const checking = check.state === 'checking';

  async function run(input: string) {
    if (await connect(input)) onConnected();
  }
  function submit(event: FormEvent) {
    event.preventDefault();
    void run(value);
  }
  return (
    <form className="server-form" onSubmit={submit}>
      <label>
        Server address
        <input
          type="text"
          inputMode="url"
          autoComplete="off"
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          placeholder="pin.example.com"
          value={value}
          onChange={event => {
            setValue(event.target.value);
            reset();
          }}
          readOnly={checking}
          autoFocus
          required
        />
      </label>
      <div className="server-status" role="status" aria-live="polite">
        {checking && <span className="server-checking">Checking the server…</span>}
        {check.state === 'error' && <span className="server-error">{check.error}</span>}
      </div>
      <div className="server-actions">
        {shortcut && (
          <button
            type="button"
            className="text-button"
            disabled={checking}
            onClick={() => {
              setValue(shortcut.url);
              void run(shortcut.url);
            }}
          >
            {shortcut.label}
          </button>
        )}
        <span className="server-actions-end">
          {secondary}
          <button className="primary" disabled={checking || !value.trim()}>
            {checking ? 'Connecting…' : submitLabel}
            {!secondary && !checking && <Icon name="arrow" size={18} />}
          </button>
        </span>
      </div>
    </form>
  );
}
