import { nativeAvailable, type PinApi } from '../api';
import { Settings } from './Settings';
import { ModalBackdrop } from '../modal';

// The browser's Settings: the same panes in a modal sheet, opened from the account menu.
export function SettingsSheet({ api, logout, onClose }: { api: PinApi; logout: () => void; onClose: () => void }) {
  return (
    <ModalBackdrop className="settings-backdrop" onDismiss={onClose}>
      <div className="settings-sheet" role="dialog" aria-modal="true" aria-label="Settings">
        <Settings api={api} signOut={logout} native={nativeAvailable} serviceUrl={api.base || window.location.origin} />
        <div className="settings-sheet-foot">
          <button className="primary" onClick={onClose}>
            Done
          </button>
        </div>
      </div>
    </ModalBackdrop>
  );
}
