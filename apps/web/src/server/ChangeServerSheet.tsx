import { ModalBackdrop } from '../modal';
import { ServerForm } from './ServerForm';
import { hostOf, originOf, type ServerConfig } from './serverConfig';
import './server.css';

// A sheet over the current window: new address, a plain statement of what happens, Cancel and Connect.
export function ChangeServerSheet({ config, onClose }: { config: ServerConfig; onClose: () => void }) {
  const current = config.url ? hostOf(config.url) : null;
  // Portalled (ModalBackdrop): the sheet holds its own form, and may be opened from inside another one (sign-in).
  return (
    <ModalBackdrop className="server-backdrop" onDismiss={onClose}>
      <div className="server-sheet" role="dialog" aria-modal="true" aria-labelledby="server-sheet-title">
        <h3 id="server-sheet-title">Change Server</h3>
        <p className="server-warning">
          {current ? `Changing servers signs you out of ${current}. ` : 'Changing servers signs you out. '}
          Your pairing with it stays on this Mac, so switching back is quick.
        </p>
        <ServerForm
          initial={config.url ? originOf(config.url) : ''}
          submitLabel="Connect"
          onConnected={onClose}
          secondary={
            <button type="button" className="secondary" onClick={onClose}>
              Cancel
            </button>
          }
        />
      </div>
    </ModalBackdrop>
  );
}
