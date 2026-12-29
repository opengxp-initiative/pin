import { useState } from 'react';
import { Icon } from '../ui';
import { ChangeServerSheet } from '../server/ChangeServerSheet';
import { lockReason, useServerConfig } from '../server/serverConfig';
import { Field } from './Form';

// The server row of Settings. The web build shows the page origin; the Mac app shows what native holds and,
// unless the organization locks it, offers Change Server…
export function ServerField({ native, serviceUrl }: { native: boolean; serviceUrl: string }) {
  if (!native) {
    return (
      <Field label="Server" help="This is the address you opened Pin from.">
        <span className="settings-url">{serviceUrl}</span>
      </Field>
    );
  }
  return <NativeServerField />;
}

function NativeServerField() {
  const config = useServerConfig();
  const [open, setOpen] = useState(false);
  if (!config) return <Field label="Server">…</Field>;
  return (
    <Field
      label="Server"
      help={config.invalid ? 'The setting delivered by your organization is not valid.' : undefined}
    >
      <span className="settings-url">{config.url ? config.url.replace(/\/api\/v1$/, '') : 'Not set'}</span>
      {config.locked ? (
        <span className="settings-mark managed">
          <Icon name="lock" size={12} /> {lockReason(config)}
        </span>
      ) : (
        <button className="secondary" onClick={() => setOpen(true)}>
          Change Server…
        </button>
      )}
      {open && <ChangeServerSheet config={config} onClose={() => setOpen(false)} />}
    </Field>
  );
}
