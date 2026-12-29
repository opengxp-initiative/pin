import { useState } from 'react';
import { Icon } from '../ui';
import { ChangeServerSheet } from './ChangeServerSheet';
import { hostOf, lockReason, type ServerConfig } from './serverConfig';
import './server.css';

// On the sign-in screen of the Mac app: which server this signs in to, and how to change it.
export function ServerLine({ config }: { config: ServerConfig }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="server-line">
      <span>
        Server <strong>{config.url ? hostOf(config.url) : 'not set'}</strong>
      </span>
      {config.locked ? (
        <span>
          <Icon name="lock" size={12} /> {lockReason(config)}
        </span>
      ) : (
        <button type="button" className="text-button" onClick={() => setOpen(true)}>
          Change Server…
        </button>
      )}
      {open && <ChangeServerSheet config={config} onClose={() => setOpen(false)} />}
    </div>
  );
}
