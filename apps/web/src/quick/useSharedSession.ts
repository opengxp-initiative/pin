import { useCallback, useEffect, useMemo, useState } from 'react';
import { PinApi, native, nativeAvailable } from '../api';
import { changedEvent } from '../server/serverConfig';

interface Shared {
  baseUrl: string;
  token: string;
}
export type SharedState =
  { status: 'loading' } | { status: 'signedOut' } | { status: 'ready'; api: PinApi; baseUrl: string };

// The quick and Settings windows have no sessionStorage of their own; native hands them the main window's session.
export function useSharedSession(): SharedState & { refresh: () => void } {
  const [session, setSession] = useState<Shared | null | undefined>(nativeAvailable ? undefined : null);
  const refresh = useCallback(() => {
    native<Shared>('quick_session').then(setSession, () => setSession(null));
  }, []);
  useEffect(() => {
    if (!nativeAvailable) return;
    refresh();
    const onVisible = () => document.visibilityState === 'visible' && refresh();
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', onVisible);
    // A server change ends the session natively; do not keep showing the old server's work meanwhile.
    let stopped = false;
    let stop = () => {};
    void import('@tauri-apps/api/event').then(async ({ listen }) => {
      const off = await listen(changedEvent, () => setSession(null));
      if (stopped) off();
      else stop = off;
    });
    return () => {
      stopped = true;
      stop();
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [refresh]);
  const api = useMemo(
    () =>
      session
        ? new PinApi(
            session.token,
            session.baseUrl.replace(/\/api\/v1$/, ''),
            () => setSession(null),
            crypto.randomUUID(),
          )
        : undefined,
    [session?.token, session?.baseUrl],
  );
  if (session === undefined) return { status: 'loading', refresh };
  if (!session || !api) return { status: 'signedOut', refresh };
  return { status: 'ready', api, baseUrl: session.baseUrl, refresh };
}
