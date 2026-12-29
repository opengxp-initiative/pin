import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { PinApi, native, nativeAvailable, type Profile, type SessionEnd, type SessionInfo } from './api';
import { idleForMs, markActive, trackActivity } from './activity';
import { interfaceSounds } from './sounds';
import { tabWorkspace } from './tabWorkspace';

/** What a sign-in returns. The browser gets no token: its session is an HttpOnly cookie. */
export interface SignedIn {
  token?: string;
  session?: SessionInfo;
}
interface Session {
  token: string;
  key: string;
  idleTimeoutMinutes?: number;
}
export type SignInGate = { notice: string; locked: boolean; providerLogoutUrl?: string };

export const sessionEnded = 'Your session ended. Sign in again.';
const lockedNotice = 'Pin locked after a period without activity. Sign in again to continue.';

/**
 * The window's session. Browser: an HttpOnly cookie, so on load we ask the server whether one exists.
 * Mac app: a bearer token held in memory here and in native memory only (never in web storage).
 */
export function useSession(base: string) {
  // `undefined` while the browser checks for an existing cookie session.
  const [session, setSession] = useState<Session | null | undefined>(nativeAvailable ? null : undefined);
  const [gate, setGate] = useState<SignInGate>({ notice: '', locked: false });
  const current = useRef<Session | null | undefined>(session);
  current.current = session;

  const endSession = useCallback((notice = '', end?: SessionEnd) => {
    interfaceSounds.reset();
    if (nativeAvailable) void native('end_session').catch(() => {});
    setSession(null);
    setGate({ notice: end === 'idle' ? lockedNotice : notice, locked: end === 'idle' });
  }, []);

  const api = useMemo(
    () =>
      new PinApi(
        session?.token ?? '',
        base,
        end => {
          // Ignore late 401s from a session that has already been replaced.
          if (current.current?.key === session?.key) endSession(sessionEnded, end);
        },
        session?.key ?? '',
      ),
    [session, base, endSession],
  );

  useEffect(() => {
    trackActivity();
    if (session !== undefined) return;
    // Back from the identity provider: the login page redeems the code; there is no session yet.
    if (/[?&]pin_(code|error)=/.test(window.location.search)) return setSession(null);
    new PinApi('', base).get<Profile>('/me').then(
      me => setSession({ token: '', key: crypto.randomUUID(), idleTimeoutMinutes: me.session?.idleTimeoutMinutes }),
      error => {
        setSession(null);
        // A cookie session that went idle while the page was closed opens on the lock screen.
        if (error?.payload?.sessionEnd === 'idle') setGate({ notice: lockedNotice, locked: true });
      },
    );
  }, []);

  useIdleLock(session?.idleTimeoutMinutes, () => endSession('', 'idle'));

  const login = useCallback((result: SignedIn) => {
    markActive();
    // The browser's shared cookie now belongs to this sign-in: this tab binds to it, other tabs check theirs.
    if (!nativeAvailable) tabWorkspace.adopt();
    setGate({ notice: '', locked: false });
    setSession({
      token: result.token ?? '',
      key: crypto.randomUUID(),
      idleTimeoutMinutes: result.session?.idleTimeoutMinutes,
    });
  }, []);

  /** Ends the session on the server too (the browser cannot clear an HttpOnly cookie itself). */
  const signOut = useCallback(async () => {
    const result = await api.post<{ providerLogoutUrl?: string }>('/auth/logout').catch(() => undefined);
    if (!nativeAvailable) tabWorkspace.settled();
    endSession();
    if (result?.providerLogoutUrl) setGate(gate => ({ ...gate, providerLogoutUrl: result.providerLogoutUrl }));
  }, [api, endSession]);

  /**
   * Takes the session a workspace switch returned. The old one is already revoked on the server. On the Mac,
   * native drops the old workspace's paired device and open folders first; the next folder use pairs or restores
   * the device of the new membership. A new session key remounts the workspace, so no old state survives.
   */
  const switched = useCallback(
    async (result: SignedIn) => {
      interfaceSounds.reset();
      if (nativeAvailable) await native('end_session').catch(() => {});
      login(result);
    },
    [login],
  );

  return { session, api, gate, login, switched, endSession, signOut, signedIn: () => Boolean(current.current) };
}

/** Hides the workspace once the person has been away for the workspace's idle timeout; the server enforces it too. */
function useIdleLock(minutes: number | undefined, lock: () => void) {
  const latest = useRef(lock);
  latest.current = lock;
  useEffect(() => {
    if (!minutes) return;
    const timer = setInterval(() => {
      if (idleForMs() >= minutes * 60_000) latest.current();
    }, 15_000);
    return () => clearInterval(timer);
  }, [minutes]);
}
