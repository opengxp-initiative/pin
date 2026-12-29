import { useCallback, useEffect, useState } from 'react';
import { message, type PinApi, type SessionInfo } from './api';
import type { SignedIn } from './useSession';
import { tabWorkspace } from './tabWorkspace';

export interface Membership {
  id: string;
  name: string;
  role: string;
  current: boolean;
}
export type Memberships = ReturnType<typeof useMemberships>;

/** The workspaces the signed-in person belongs to, and a switch that hands the new session to `onSwitched`. */
export function useMemberships(api: PinApi, onSwitched: (result: SignedIn) => void, onError: (text: string) => void) {
  const [workspaces, setWorkspaces] = useState<Membership[]>([]);
  useEffect(() => {
    let live = true;
    api.get<{ workspaces: Membership[] }>('/me/workspaces').then(
      result => live && setWorkspaces(result.workspaces),
      () => live && setWorkspaces([]),
    );
    return () => void (live = false);
  }, [api]);

  // The server revokes this session and returns one bound to the target: a cookie in the browser, a token on the Mac.
  const switchTo = useCallback(
    async (workspace: string) => {
      // In the browser the switch replaces the cookie every tab shares; the others hold their writes meanwhile.
      tabWorkspace.changing();
      try {
        onSwitched(await api.post<{ token?: string; session?: SessionInfo }>('/auth/switch-workspace', { workspace }));
      } catch (failure) {
        tabWorkspace.settled();
        onError(message(failure));
      }
    },
    [api, onSwitched, onError],
  );

  return { workspaces, current: workspaces.find(w => w.current), switchTo };
}
