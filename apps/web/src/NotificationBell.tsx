import { useCallback, useEffect, useRef, useState } from 'react';
import type { PinApi } from './api';
import { Icon } from './ui';
import './notifications.css';

interface Item {
  id: string;
  title: string;
  section: string;
  createdAt: string;
  readAt: string | null;
}
interface Feed {
  unread: number;
  items: Item[];
}

// The bell sits in the account row at a fixed size, so a new notification only changes the badge, never the layout.
export function NotificationBell({ api, onNavigate }: { api: PinApi; onNavigate: (section: string) => void }) {
  const [feed, setFeed] = useState<Feed>({ unread: 0, items: [] });
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const load = useCallback(() => api.get<Feed>('/notifications').then(setFeed, () => undefined), [api]);
  useEffect(() => {
    void load();
    const timer = setInterval(load, 30000);
    window.addEventListener('focus', load);
    return () => {
      clearInterval(timer);
      window.removeEventListener('focus', load);
    };
  }, [load]);
  useEffect(() => {
    if (!open) return;
    const close = (event: MouseEvent) => !root.current?.contains(event.target as Node) && setOpen(false);
    const escape = (event: KeyboardEvent) => event.key === 'Escape' && setOpen(false);
    document.addEventListener('mousedown', close);
    document.addEventListener('keydown', escape);
    return () => {
      document.removeEventListener('mousedown', close);
      document.removeEventListener('keydown', escape);
    };
  }, [open]);

  async function markAll() {
    await api.post('/notifications/read', {}).catch(() => undefined);
    await load();
  }
  async function openItem(item: Item) {
    setOpen(false);
    if (!item.readAt) await api.post('/notifications/read', { ids: [item.id] }).catch(() => undefined);
    onNavigate(item.section);
    await load();
  }
  const label = feed.unread ? `Notifications, ${feed.unread} unread` : 'Notifications';
  return (
    <div className="bell" ref={root}>
      <button
        className="bell-trigger"
        aria-label={label}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen(!open)}
      >
        <Icon name="bell" size={16} />
        <span className="bell-badge" aria-hidden="true" data-empty={feed.unread === 0}>
          {feed.unread > 9 ? '9+' : feed.unread}
        </span>
      </button>
      {open && (
        <div className="bell-panel" role="dialog" aria-label="Notifications">
          <div className="bell-head">
            <strong>Notifications</strong>
            <button className="text-button" disabled={!feed.unread} onClick={() => void markAll()}>
              Mark all read
            </button>
          </div>
          {feed.items.length === 0 ? (
            <p className="caption bell-empty">Nothing needs your attention.</p>
          ) : (
            <ul>
              {feed.items.map(item => (
                <li key={item.id}>
                  <button className={item.readAt ? '' : 'unread'} onClick={() => void openItem(item)}>
                    <span>{item.title}</span>
                    <small>{new Date(item.createdAt).toLocaleString()}</small>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}
