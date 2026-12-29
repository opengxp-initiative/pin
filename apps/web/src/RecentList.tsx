import type { RecentItem } from './useRecents';
import { runStatusLabel } from './ui';
import { ERASED_NOTICE } from './erased';

export interface RecentCopy {
  label: string;
  empty: string;
}

export function RecentList({
  items,
  copy,
  selectedId,
  onOpen,
}: {
  items: RecentItem[];
  copy: RecentCopy;
  selectedId: string;
  onOpen: (item: RecentItem) => void;
}) {
  return (
    <div className="recent">
      <span className="eyebrow">{copy.label}</span>
      {items.length ? (
        items.slice(0, 12).map(item => (
          <button
            className={selectedId === item.id ? 'selected' : ''}
            aria-current={selectedId === item.id ? 'true' : undefined}
            key={item.id}
            onClick={() => onOpen(item)}
            title={`${item.title} · ${new Date(item.createdAt).toLocaleString()}`}
          >
            <span>{item.title || ERASED_NOTICE}</span>
            <small>{caption(item)}</small>
          </button>
        ))
      ) : (
        <p className="caption">{copy.empty}</p>
      )}
    </div>
  );
}

// Controlled sessions say whether the model has been asked yet; chats just show the date.
function caption(item: RecentItem): string {
  const when = new Date(item.createdAt);
  if (item.mode === 'chat') return when.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  const state = item.run ? runStatusLabel(item.run) : '';
  const stamp = when.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  return state === 'not yet run' ? `${stamp} · not yet run` : stamp;
}
