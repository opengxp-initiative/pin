import './private-chat.css';
import type { WorkspaceState } from './useWorkspace';

export function PrivateChatSwitch({ state }: { state: WorkspaceState }) {
  const { privateChat } = state;
  if (!privateChat.visible) return null;
  return (
    <label className="private-switch">
      Private chat
      <input
        type="checkbox"
        role="switch"
        checked={privateChat.on}
        disabled={state.busy}
        onChange={e => privateChat.set(e.target.checked)}
      />
    </label>
  );
}
