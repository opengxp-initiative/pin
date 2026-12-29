import { createContext, useCallback, useEffect, useState } from 'react';
import { nativeAvailable, type Actor, type PinApi, type Profile } from './api';
import { tabWorkspace, type TabBinding } from './tabWorkspace';
import type { Membership } from './useMemberships';

/** Who the shared session belongs to when this tab last checked. */
export interface SessionIdentity {
  binding: TabBinding;
  personName: string;
  workspaces: Membership[];
}

/** The workspace and person a confirmation or signature acts as; shown by every "Confirm it is you". */
export const ActingIn = createContext<{ workspace: string; person: string } | undefined>(undefined);

/**
 * Keeps this tab on its own workspace (tabWorkspace.ts). In the browser it compares the session the server
 * reports with the tab's binding and reports a conflict; in the Mac app each window has its own bearer session,
 * so only the acting-in name is needed.
 */
export function useTabBinding(api: PinApi, profile: Profile | undefined) {
  const [kind, setKind] = useState(tabWorkspace.kind);
  const [workspaces, setWorkspaces] = useState<Membership[]>([]);
  const [current, setCurrent] = useState<SessionIdentity>();
  useEffect(() => tabWorkspace.subscribe(() => setKind(tabWorkspace.kind)), []);
  useEffect(() => {
    let live = true;
    api.get<{ workspaces: Membership[] }>('/me/workspaces').then(
      result => live && setWorkspaces(result.workspaces),
      () => undefined,
    );
    return () => void (live = false);
  }, [api]);

  const observe = useCallback((actor: Actor, list: Membership[]) => {
    const identity = identityOf(actor, list);
    setCurrent(identity);
    tabWorkspace.observe(identity.binding);
  }, []);
  // Another tab changed (or is changing) the shared session: read it again.
  const check = useCallback(async () => {
    const me = await api.get<Profile>('/me');
    const list = await api.get<{ workspaces: Membership[] }>('/me/workspaces').then(
      result => result.workspaces,
      () => [],
    );
    observe(me.actor, list);
  }, [api, observe]);
  useEffect(() => {
    if (nativeAvailable) return;
    const verify = () => void check().catch(() => undefined);
    tabWorkspace.verify = verify;
    return () => {
      if (tabWorkspace.verify === verify) tabWorkspace.verify = undefined;
    };
  }, [check]);
  useEffect(() => {
    if (!nativeAvailable && profile) observe(profile.actor, workspaces);
  }, [profile, workspaces, observe]);

  const actingIn = profile && {
    workspace: nameOf(profile.actor.workspace, workspaces),
    person: profile.actor.name,
  };
  return { conflict: kind === 'conflict', bound: tabWorkspace.binding, current, actingIn, check };
}

function identityOf(actor: Actor, workspaces: Membership[]): SessionIdentity {
  const name = workspaces.find(w => w.id === actor.workspace)?.name;
  return {
    binding: { workspace: actor.workspace, person: actor.personId ?? actor.id, ...(name && { name }) },
    personName: actor.name,
    workspaces,
  };
}

const nameOf = (id: string, workspaces: Membership[]) => workspaces.find(w => w.id === id)?.name ?? id;
