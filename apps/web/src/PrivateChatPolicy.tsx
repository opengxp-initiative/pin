import type { Policy } from './api';

/** The workspace policy's private chat setting, saved with the rest of the policy (reason and confirmation). */
export function PrivateChatPolicy({ policy, onChange }: { policy: Policy; onChange: (policy: Policy) => void }) {
  const setting = {
    enabled: policy.privateChat?.enabled !== false,
    maxIdleMinutes: policy.privateChat?.maxIdleMinutes,
  };
  const set = (next: Partial<typeof setting>) => onChange({ ...policy, privateChat: { ...setting, ...next } });
  return (
    <fieldset>
      <label className="checkbox-line">
        <input type="checkbox" checked={setting.enabled} onChange={e => set({ enabled: e.target.checked })} /> Allow
        private chats on company-private models
      </label>
      <label className="narrow-field">
        Erase an idle private chat after (minutes)
        <input
          type="number"
          min="5"
          max="240"
          disabled={!setting.enabled}
          value={setting.maxIdleMinutes ?? 60}
          onChange={e => set({ maxIdleMinutes: Number(e.target.value) })}
        />
      </label>
      <p className="caption">
        Private chat content is never kept, listed or shown to anyone else; the Trail records only that a private chat
        ran, its model and cost. Turning it off ends every open private chat now and erases its content.
      </p>
    </fieldset>
  );
}
