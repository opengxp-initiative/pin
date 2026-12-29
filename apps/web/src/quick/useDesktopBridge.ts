import { useEffect, useRef } from 'react';
import { native, nativeAvailable } from '../api';
import { keepInMenuBarKey, readKeepInMenuBar } from '../settings/storage';
import { parseNavigation, type Navigation } from './handoff';
import { windowClosingEvent } from '../usePrivateChat';

interface Bridge {
  token: string;
  base: string;
  onNavigate: (nav: Navigation) => void;
  onSignOut: () => void;
}

// The main window's link to the other native windows (quick prompt, Settings). A no-op in the browser.
export function useDesktopBridge({ token, base, onNavigate, onSignOut }: Bridge) {
  const handlers = useRef({ onNavigate, onSignOut });
  handlers.current = { onNavigate, onSignOut };

  // The session follows login, restore, sign-out and session end; native holds it in memory only.
  useEffect(() => {
    if (!nativeAvailable) return;
    const call = token
      ? native('set_quick_session', { baseUrl: `${base || window.location.origin}/api/v1`, token })
      : native('clear_quick_session');
    call.catch(() => {});
  }, [token, base]);

  useEffect(() => {
    if (!nativeAvailable) return;
    let stopped = false;
    const unlisten: (() => void)[] = [];
    void import('@tauri-apps/api/event').then(async ({ listen }) => {
      const subscriptions = [
        await listen('pin://navigate', event => {
          const nav = parseNavigation(event.payload);
          if (nav) handlers.current.onNavigate(nav);
        }),
        await listen('pin://sign-out', () => handlers.current.onSignOut()),
        // Closing the main window (even to the menu bar) leaves a private chat; the page itself may stay loaded.
        await listen('pin://window-closing', () => window.dispatchEvent(new Event(windowClosingEvent))),
      ];
      if (stopped) subscriptions.forEach(stop => stop());
      else unlisten.push(...subscriptions);
    });
    return () => {
      stopped = true;
      unlisten.forEach(stop => stop());
    };
  }, []);

  // Native owns the close-window policy; the preference is stored per viewer and pushed here.
  useEffect(() => {
    if (!nativeAvailable) return;
    const sync = () => void native('set_keep_in_menu_bar', { enabled: readKeepInMenuBar() }).catch(() => {});
    const onStorage = (event: StorageEvent) => {
      if (event.key === keepInMenuBarKey || event.key === null) sync();
    };
    sync();
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, []);
}
